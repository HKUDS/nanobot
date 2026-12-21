import { useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronRight,
  ExternalLink,
  PauseCircle,
  PlayCircle,
  Search,
  Server,
  ShieldCheck,
} from "@/icons";

import {
  APPS_DIALOG_CARD_CLASS,
  AppsDialogHeader,
  AppsDialogTabBadge,
} from "@/components/settings/system/apps-dialog-primitives";
import { hasActionKey } from "@/components/settings/system/systemSettingsHelpers";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { LoadingRing } from "@/components/ui/loading-ring";
import { RollingNumber, SlideSwap } from "@/components/ui/motion-primitives";
import { IconSearchField, SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { LocalToastViewport } from "@/components/ui/toast";
import type {
  AgentPluginRuntimeServiceInfo,
  AgentPluginSkillInfo,
  AgentPluginWebUIViewInfo,
  McpPresetInfo,
} from "@/lib/types";
import {
  getAgentPluginPackageName,
  hasLegacyEnableControl,
  isRuntimeServiceActive,
  runtimeServiceStatusMeta,
} from "@/lib/plugin-status";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";

type AgentPluginTab = "overview" | "skills";

const PLUGIN_TAB_ORDER: AgentPluginTab[] = ["overview", "skills"];

export function AgentPluginDialog({
  plugin,
  open,
  actionKey,
  icon,
  onOpenChange,
  onAction,
  onAuthorizePages,
  onOpenPage,
}: {
  plugin: McpPresetInfo;
  open: boolean;
  actionKey: string | null;
  icon?: ReactNode;
  onOpenChange: (open: boolean) => void;
  onAction: (action: "enable" | "disable", name: string) => void;
  onAuthorizePages?: (
    pluginName: string,
    enabled: boolean,
    options: { fingerprint?: string; views?: string[]; displayName?: string },
  ) => void | Promise<boolean | void>;
  onOpenPage?: (pluginName: string, viewId: string) => void;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const enabled = Boolean(plugin.enabled);
  const packageName = getAgentPluginPackageName(plugin);
  const webuiViews = useMemo(() => plugin.webui_views ?? [], [plugin.webui_views]);
  const runtimeService = plugin.runtime_service?.declared ? plugin.runtime_service : undefined;
  const pagesAuthorized = Boolean(plugin.webui_authorized);
  const pagesChanged = Boolean(plugin.webui_fingerprint_changed);
  const pagesBusy = hasActionKey(actionKey, `webui:${packageName}`);
  const action = enabled ? "disable" : "enable";
  const busy = hasActionKey(actionKey, `${action}:${plugin.name}`);
  const showLegacyEnable = hasLegacyEnableControl(plugin);
  const runtimeMeta = runtimeService ? runtimeServiceStatusMeta(runtimeService) : null;
  const runtimeActive = isRuntimeServiceActive(runtimeService);
  let statusLabel: string;
  let statusTone: "success" | "warning" | "neutral";
  if (!showLegacyEnable && webuiViews.length === 0 && runtimeMeta) {
    statusLabel = tx(runtimeMeta.labelKey, runtimeMeta.fallback);
    statusTone = runtimeMeta.tone;
  } else if (!showLegacyEnable) {
    if (pagesAuthorized) {
      statusLabel = t("settings.values.enabled");
      statusTone = "success";
    } else if (runtimeActive && runtimeMeta) {
      statusLabel = tx(runtimeMeta.labelKey, runtimeMeta.fallback);
      statusTone = "success";
    } else if (pagesChanged || runtimeService?.fingerprint_changed) {
      statusLabel = tx("settings.apps.runtimeStatusChanged", "Files changed");
      statusTone = "warning";
    } else {
      statusLabel = t("settings.values.disabled");
      statusTone = "neutral";
    }
  } else if (enabled) {
    statusLabel = t("settings.values.enabled");
    statusTone = "success";
  } else if (pagesAuthorized) {
    statusLabel = t("settings.values.enabled");
    statusTone = "success";
  } else if (runtimeActive && runtimeMeta) {
    statusLabel = tx(runtimeMeta.labelKey, runtimeMeta.fallback);
    statusTone = "success";
  } else {
    statusLabel = t("settings.values.disabled");
    statusTone = "neutral";
  }
  const description = plugin.description || plugin.note || plugin.display_name;
  const permissions = useMemo(
    () => (plugin.permissions?.length ? plugin.permissions : splitCommaItems(plugin.requires)),
    [plugin.permissions, plugin.requires],
  );
  const servers = useMemo(
    () => (plugin.plugin_servers?.length ? plugin.plugin_servers : splitCommaItems(plugin.connection_summary)),
    [plugin.connection_summary, plugin.plugin_servers],
  );
  const skills = useMemo(() => plugin.plugin_skills ?? [], [plugin.plugin_skills]);
  const hasSkillsTab = skills.length > 0;
  const formattedVersion = plugin.version ? `v${plugin.version.replace(/^v/i, "")}` : "";

  const [tab, setTab] = useState<AgentPluginTab>("overview");
  const [skillQuery, setSkillQuery] = useState("");
  const activeTab: AgentPluginTab = hasSkillsTab ? tab : "overview";
  const [tabNav, setTabNav] = useState<{ tab: AgentPluginTab; direction: number }>({
    tab: activeTab,
    direction: 1,
  });
  if (tabNav.tab !== activeTab) {
    setTabNav({
      tab: activeTab,
      direction: PLUGIN_TAB_ORDER.indexOf(activeTab) >= PLUGIN_TAB_ORDER.indexOf(tabNav.tab) ? 1 : -1,
    });
  }

  const tabs: Array<{ value: AgentPluginTab; label: ReactNode }> = [
    { value: "overview", label: tx("settings.mcp.overviewTab", "Overview") },
    {
      value: "skills",
      label: (
        <span className="inline-flex items-center justify-center gap-1.5">
          <span>{tx("settings.apps.pluginSkills", "Skills")}</span>
          <AppsDialogTabBadge count={skills.length} active={activeTab === "skills"} />
        </span>
      ),
    },
  ];
  const activePanelLabel = activeTab === "overview"
    ? tx("settings.mcp.overviewTab", "Overview")
    : tx("settings.apps.pluginSkills", "Skills");
  const skillsPinnedLayout = hasSkillsTab && activeTab === "skills";
  const resolvedIcon = icon ?? <FallbackPluginIcon plugin={plugin} />;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className={cn(
          "flex w-[calc(100vw-2rem)] max-w-[42rem] flex-col gap-0 overflow-hidden p-0",
          hasSkillsTab
            ? "h-[min(35rem,calc(100dvh-2rem))]"
            : "max-h-[min(35rem,calc(100dvh-2rem))]",
        )}
      >
        <LocalToastViewport surface="catalog" />
        <AppsDialogHeader
          icon={resolvedIcon}
          title={plugin.display_name}
          description={description}
          statusLabel={statusLabel}
          statusTone={statusTone}
          closeLabel={tx("common.close", "Close")}
          onClose={() => onOpenChange(false)}
        >
          {hasSkillsTab ? (
            <SegmentedControl
              value={activeTab}
              options={tabs}
              onChange={setTab}
              mode="tabs"
              ariaLabel={tx("settings.apps.pluginTabs", "Agent Plugin sections")}
              className="w-full"
              itemClassName="flex-1 py-1.5 text-[13px] font-medium"
            />
          ) : null}
        </AppsDialogHeader>

        <div
          role={hasSkillsTab ? "tabpanel" : undefined}
          aria-label={hasSkillsTab ? activePanelLabel : undefined}
          className={cn(
            "min-h-0 flex-1 px-5 sm:px-6",
            skillsPinnedLayout
              ? "flex flex-col overflow-hidden py-4 [&>div]:flex [&>div]:min-h-0 [&>div]:flex-1 [&>div]:flex-col"
              : "overflow-y-auto overscroll-contain py-4",
          )}
        >
          {!skillsPinnedLayout && <Scrollbar />}
          {hasSkillsTab ? (
            <SlideSwap
              contentKey={activeTab}
              direction={tabNav.direction}
              className={cn(skillsPinnedLayout && "flex min-h-0 flex-1 flex-col")}
            >
              {activeTab === "overview" ? (
                <PluginOverviewPanel
                  plugin={plugin}
                  packageName={packageName}
                  description={description}
                  permissions={permissions}
                  servers={servers}
                  skills={skills}
                  webuiViews={webuiViews}
                  runtimeService={runtimeService}
                  pagesAuthorized={pagesAuthorized}
                  pagesChanged={pagesChanged}
                  pagesBusy={pagesBusy}
                  onAuthorizePages={onAuthorizePages}
                  onOpenPage={onOpenPage ? (viewId) => {
                    onOpenChange(false);
                    onOpenPage(packageName, viewId);
                  } : undefined}
                  onOpenSkills={() => setTab("skills")}
                />
              ) : (
                <PluginSkillsPanel
                  skills={skills}
                  enabled={enabled}
                  query={skillQuery}
                  onQueryChange={setSkillQuery}
                />
              )}
            </SlideSwap>
          ) : (
            <PluginOverviewPanel
              plugin={plugin}
              packageName={packageName}
              description={description}
              permissions={permissions}
              servers={servers}
              skills={skills}
              webuiViews={webuiViews}
              runtimeService={runtimeService}
              pagesAuthorized={pagesAuthorized}
              pagesChanged={pagesChanged}
              pagesBusy={pagesBusy}
              onAuthorizePages={onAuthorizePages}
              onOpenPage={onOpenPage ? (viewId) => {
                onOpenChange(false);
                onOpenPage(packageName, viewId);
              } : undefined}
            />
          )}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-foreground/[0.07] bg-foreground/[0.025] px-5 py-3 dark:border-white/[0.08] dark:bg-white/[0.025] sm:px-6">
          <div className="flex min-w-0 items-center gap-2 text-[12px] text-muted-foreground">
            <code className="truncate font-mono select-text">{packageName}</code>
            {formattedVersion ? (
              <span className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-0.5 font-mono text-[11px] font-medium leading-none text-muted-foreground dark:bg-white/[0.08]">
                {formattedVersion}
              </span>
            ) : null}
          </div>
          {showLegacyEnable ? (
            <Button
              type="button"
              variant={enabled ? "outline" : "default"}
              disabled={busy}
              onClick={() => {
                onOpenChange(false);
                onAction(action, plugin.name);
              }}
              className={cn(
                "h-9 shrink-0 rounded-full ps-3.5 pe-4 text-[13px] font-semibold",
                enabled && "bg-background",
              )}
            >
              {busy ? (
                <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
              ) : enabled ? (
                <PauseCircle className="mr-1.5 h-3.5 w-3.5" aria-hidden />
              ) : (
                <PlayCircle className="mr-1.5 h-3.5 w-3.5" aria-hidden />
              )}
              {t(enabled ? "settings.nanobotFeatures.disable" : "settings.nanobotFeatures.enable")}
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function PluginOverviewPanel({
  plugin,
  packageName,
  description,
  permissions,
  servers,
  skills,
  webuiViews,
  runtimeService,
  pagesAuthorized,
  pagesChanged,
  pagesBusy,
  onAuthorizePages,
  onOpenPage,
  onOpenSkills,
}: {
  plugin: McpPresetInfo;
  packageName: string;
  description: string;
  permissions: string[];
  servers: string[];
  skills: AgentPluginSkillInfo[];
  webuiViews: AgentPluginWebUIViewInfo[];
  runtimeService?: AgentPluginRuntimeServiceInfo;
  pagesAuthorized: boolean;
  pagesChanged: boolean;
  pagesBusy: boolean;
  onAuthorizePages?: (
    pluginName: string,
    enabled: boolean,
    options: { fingerprint?: string; views?: string[]; displayName?: string },
  ) => void | Promise<boolean | void>;
  onOpenPage?: (viewId: string) => void;
  onOpenSkills?: () => void;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const previewSkills = skills.slice(0, 4);
  const categoryLabel = plugin.category && plugin.category !== "Plugin" ? plugin.category : "";
  const fingerprint = plugin.plugin_fingerprint ?? "";

  return (
    <div className="space-y-3.5">
      <section className={cn(APPS_DIALOG_CARD_CLASS, "px-4 py-3.5")}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="text-[13px] font-semibold text-foreground">
              {tx("settings.mcp.about", "About")}
            </h3>
            {categoryLabel ? (
              <span className="rounded-full bg-foreground/[0.055] px-2 py-0.5 text-[11px] font-medium leading-none text-muted-foreground dark:bg-white/[0.08]">
                {categoryLabel}
              </span>
            ) : null}
          </div>
          {plugin.docs_url ? (
            <a
              href={plugin.docs_url}
              target="_blank"
              rel="noreferrer"
              className="group inline-flex items-center gap-1 rounded-full text-[12.5px] font-semibold text-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {tx("settings.mcp.openDocs", "Open docs")}
              <ExternalLink
                className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 motion-reduce:transition-none"
                aria-hidden
              />
            </a>
          ) : null}
        </div>
        <p className="mt-1.5 max-w-[62ch] text-[13.5px] leading-[1.55] text-muted-foreground">
          {description}
        </p>
      </section>

      {webuiViews.length ? (
        <section
          data-testid="plugin-pages-section"
          className={cn(APPS_DIALOG_CARD_CLASS, "overflow-hidden")}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-foreground/[0.06] bg-foreground/[0.02] px-4 py-2.5 dark:border-white/[0.07] dark:bg-white/[0.02]">
            <div className="flex min-w-0 items-center gap-2">
              <h3 className="text-[13px] font-semibold text-foreground">
                {tx("settings.apps.pluginPages", "Pages")}
              </h3>
              {fingerprint ? (
                <code
                  data-testid="plugin-package-fingerprint"
                  title={fingerprint}
                  className="truncate rounded-full bg-foreground/[0.06] px-2 py-0.5 font-mono text-[11px] text-muted-foreground select-all dark:bg-white/[0.08]"
                >
                  {fingerprint.slice(0, 12)}
                </code>
              ) : null}
            </div>
            {onAuthorizePages ? (
              <Button
                type="button"
                size="sm"
                variant={pagesAuthorized ? "outline" : "default"}
                data-testid="plugin-pages-auth-toggle"
                disabled={pagesBusy || (!pagesAuthorized && !fingerprint)}
                onClick={() => {
                  void onAuthorizePages(packageName, !pagesAuthorized, {
                    fingerprint,
                    views: webuiViews.map((item) => item.id),
                    displayName: plugin.display_name,
                  });
                }}
                className="h-8 rounded-full px-3 text-[12px] font-semibold"
              >
                {pagesBusy ? (
                  <LoadingRing className="mr-1.5 h-3.5 w-3.5" />
                ) : pagesAuthorized ? (
                  <PauseCircle className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                ) : (
                  <PlayCircle className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                )}
                {pagesAuthorized
                  ? tx("settings.apps.revokePages", "Revoke pages")
                  : tx("settings.apps.grantPages", "Allow pages")}
              </Button>
            ) : null}
          </div>
          {pagesChanged ? (
            <p
              data-testid="plugin-pages-changed"
              className="border-b border-foreground/[0.055] px-4 py-2 text-[12px] font-medium text-amber-700 dark:border-white/[0.06] dark:text-amber-300"
            >
              {tx("settings.apps.pluginPagesChanged", "Package files changed. Review and allow pages again.")}
            </p>
          ) : null}
          <ul>
            {webuiViews.map((view) => (
              <li
                key={view.id}
                className="flex items-center justify-between gap-3 border-b border-foreground/[0.055] px-4 py-2.5 last:border-b-0 dark:border-white/[0.06]"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-foreground">
                    {view.title}
                  </div>
                  <code className="font-mono text-[11.5px] text-muted-foreground">
                    {view.id}
                  </code>
                </div>
                {view.authorized && onOpenPage ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`dialog-open-plugin-view:${packageName}:${view.id}`}
                    onClick={() => onOpenPage(view.id)}
                    className="h-8 shrink-0 rounded-full px-3 text-[12px] font-semibold"
                  >
                    {tx("settings.apps.openPage", "Open")}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {runtimeService ? (
        <PluginRuntimeServiceSection
          service={runtimeService}
          fingerprint={webuiViews.length === 0 ? fingerprint : ""}
        />
      ) : null}

      {previewSkills.length ? (
        <section className="rounded-floating bg-muted/45 px-4 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[13px] font-semibold text-foreground">
              {tx("settings.apps.pluginSkills", "Skills")}
            </h3>
            {onOpenSkills ? (
              <button
                type="button"
                onClick={onOpenSkills}
                className="group inline-flex items-center gap-1 rounded-full text-[12px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>{tx("settings.apps.viewAllSkills", "View all")}</span>
                <ChevronRight
                  className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none"
                  aria-hidden
                />
              </button>
            ) : null}
          </div>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {previewSkills.map((skill) => (
              <code
                key={skill.name}
                className="max-w-full truncate rounded-full bg-background px-3 py-1 text-[12.5px] text-foreground/75"
              >
                {skill.name}
              </code>
            ))}
            {skills.length > previewSkills.length && onOpenSkills ? (
              <button
                type="button"
                onClick={onOpenSkills}
                className="rounded-full bg-background px-3 py-1 text-[12.5px] font-medium tabular-nums text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                +{skills.length - previewSkills.length}
              </button>
            ) : null}
          </div>
        </section>
      ) : null}

      {servers.length ? (
        <section className="rounded-floating bg-muted/45 px-4 py-3.5">
          <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
            <Server className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
            <span>{tx("settings.apps.pluginServers", "MCP servers")}</span>
          </h3>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {servers.map((server) => (
              <code
                key={server}
                className="max-w-full truncate rounded-full bg-background px-3 py-1 font-mono text-[12.5px] text-foreground/80"
              >
                {server}
              </code>
            ))}
          </div>
        </section>
      ) : null}

      {permissions.length ? (
        <section className={cn(APPS_DIALOG_CARD_CLASS, "overflow-hidden")}>
          <div className="flex items-center justify-between gap-2 border-b border-foreground/[0.06] bg-foreground/[0.02] px-4 py-2 dark:border-white/[0.07] dark:bg-white/[0.02]">
            <h3 className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-foreground">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate">{t("settings.apps.pluginPermissions")}</span>
            </h3>
            <span
              aria-hidden
              className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[11px] font-medium leading-none tabular-nums text-muted-foreground dark:bg-white/[0.08]"
            >
              {permissions.length}
            </span>
          </div>
          <ul>
            {permissions.map((permission, index) => (
              <li
                key={`${index}:${permission}`}
                className="flex items-start gap-2.5 border-b border-foreground/[0.055] px-4 py-2 last:border-b-0 dark:border-white/[0.06]"
              >
                <span
                  aria-hidden
                  className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-foreground/30 dark:bg-white/30"
                />
                <span className="min-w-0 flex-1 select-text text-[13px] leading-5 text-foreground/85">
                  {permission}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function PluginRuntimeServiceSection({
  service,
  fingerprint,
}: {
  service: AgentPluginRuntimeServiceInfo;
  fingerprint: string;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const meta = runtimeServiceStatusMeta(service);
  return (
    <section
      data-testid="plugin-runtime-service-section"
      className={cn(APPS_DIALOG_CARD_CLASS, "overflow-hidden")}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-foreground/[0.06] bg-foreground/[0.02] px-4 py-2.5 dark:border-white/[0.07] dark:bg-white/[0.02]">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="text-[13px] font-semibold text-foreground">
            {tx("settings.apps.runtimeService", "Background service")}
          </h3>
          {fingerprint ? (
            <code
              data-testid="plugin-runtime-fingerprint"
              title={fingerprint}
              className="truncate rounded-full bg-foreground/[0.06] px-2 py-0.5 font-mono text-[11px] text-muted-foreground select-all dark:bg-white/[0.08]"
            >
              {fingerprint.slice(0, 12)}
            </code>
          ) : null}
        </div>
        <span
          data-testid="plugin-runtime-service-status"
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium ring-1 ring-inset",
            meta.tone === "success" && "bg-emerald-500/10 text-emerald-700 ring-emerald-500/20 dark:text-emerald-300 dark:ring-emerald-400/20",
            meta.tone === "warning" && "bg-amber-500/10 text-amber-700 ring-amber-500/25 dark:text-amber-300 dark:ring-amber-400/25",
            meta.tone === "neutral" && "bg-foreground/[0.05] text-muted-foreground ring-foreground/[0.08] dark:bg-white/[0.07] dark:ring-white/[0.1]",
          )}
        >
          <span className={cn("h-1.5 w-1.5 rounded-full bg-current", meta.tone === "neutral" && "opacity-55")} aria-hidden />
          {tx(meta.labelKey, meta.fallback)}
        </span>
      </div>
      <p className="px-4 py-2.5 text-[12.5px] leading-5 text-muted-foreground">
        {service.status === "fingerprint_changed"
          ? tx("settings.apps.runtimeServiceChangedHint", "Package files changed. Review and re-authorize in gateway configuration.")
          : service.status === "authorized"
            ? tx("settings.apps.runtimeServiceAuthorizedHint", "Authorized in gateway configuration. Restart the gateway to start this service.")
            : tx("settings.apps.runtimeServiceHint", "Runs as a background gateway service managed in configuration.")}
      </p>
    </section>
  );
}

function PluginSkillsPanel({
  skills,
  enabled,
  query,
  onQueryChange,
}: {
  skills: AgentPluginSkillInfo[];
  enabled: boolean;
  query: string;
  onQueryChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const search = useSettledSearch(query);
  const input = useRef<HTMLInputElement>(null);
  const normalizedQuery = search.query.trim().toLowerCase();
  const filteredSkills = useMemo(
    () =>
      skills.filter((skill) => {
        if (!normalizedQuery) return true;
        return (
          skill.name.toLowerCase().includes(normalizedQuery)
          || skill.description.toLowerCase().includes(normalizedQuery)
        );
      }),
    [normalizedQuery, skills],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex shrink-0 items-center gap-2">
        <IconSearchField
          inputRef={input}
          {...search.inputProps}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onClear={() => {
            onQueryChange("");
            input.current?.focus();
          }}
          aria-label={tx("settings.apps.searchPluginSkills", "Search skills")}
          placeholder={tx("settings.apps.searchPluginSkills", "Search skills")}
          className="h-9 rounded-control border-foreground/[0.09] bg-background/85 text-[13px] transition-colors hover:border-foreground/15 focus-visible:border-foreground/25 dark:border-white/[0.1] dark:bg-background/45 dark:hover:border-white/[0.18]"
        />
      </div>

      <div className={cn(APPS_DIALOG_CARD_CLASS, "flex min-h-0 flex-1 flex-col overflow-hidden")}>
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-foreground/[0.06] bg-foreground/[0.02] px-3.5 py-2 dark:border-white/[0.07] dark:bg-white/[0.02]">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden
              className={cn(
                "h-1.5 w-1.5 shrink-0 rounded-full transition-colors",
                enabled ? "bg-emerald-500 dark:bg-emerald-400" : "bg-foreground/20 dark:bg-white/20",
              )}
            />
            <span className="truncate text-[12.5px] font-medium tabular-nums text-muted-foreground">
              <RollingNumber
                value={t("settings.apps.pluginSkillCount", {
                  count: skills.length,
                  defaultValue: "{{count}} included",
                })}
                numericValue={skills.length}
              />
            </span>
            {normalizedQuery ? (
              <span className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground dark:bg-white/[0.08]">
                <RollingNumber
                  value={`${filteredSkills.length} / ${skills.length}`}
                  numericValue={filteredSkills.length}
                />
              </span>
            ) : null}
          </div>
        </div>

        <SearchSummary query={search.query} pending={search.pending} count={filteredSkills.length} />

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <Scrollbar compact />
          {filteredSkills.length ? (
            filteredSkills.map((skill) => (
              <div
                key={skill.name}
                className="flex min-h-11 items-start gap-2.5 border-b border-foreground/[0.055] px-3.5 py-2.5 last:border-b-0 dark:border-white/[0.06]"
              >
                <span
                  aria-hidden
                  className={cn(
                    "mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full transition-colors",
                    enabled ? "bg-emerald-500 dark:bg-emerald-400" : "bg-foreground/20 dark:bg-white/20",
                  )}
                />
                <div className="min-w-0 flex-1">
                  <code
                    title={skill.name}
                    className={cn(
                      "block truncate font-mono text-[13px] leading-5 tracking-[-0.01em] select-text",
                      enabled ? "font-medium text-foreground" : "font-normal text-muted-foreground",
                    )}
                  >
                    <SearchMark text={skill.name} query={search.query} />
                  </code>
                  {skill.description ? (
                    <p
                      title={skill.description}
                      className={cn(
                        "mt-0.5 line-clamp-2 text-[12px] leading-[1.4]",
                        enabled ? "text-muted-foreground" : "text-muted-foreground/75",
                      )}
                    >
                      <SearchMark text={skill.description} query={search.query} />
                    </p>
                  ) : null}
                </div>
              </div>
            ))
          ) : (
            <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-12 text-center">
              <div className="grid h-9 w-9 place-items-center rounded-full bg-foreground/[0.05] text-muted-foreground dark:bg-white/[0.07]">
                <Search className="h-4 w-4" aria-hidden />
              </div>
              <p className="text-[13px] text-muted-foreground">
                {tx("settings.apps.noMatchingPluginSkills", "No skills match this search")}
              </p>
              {query ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    onQueryChange("");
                    input.current?.focus();
                  }}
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

function FallbackPluginIcon({ plugin }: { plugin: McpPresetInfo }) {
  const bg = plugin.brand_color || "hsl(var(--muted))";
  const initials = plugin.display_name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("") || plugin.name.slice(0, 2).toUpperCase();
  return (
    <span
      className={cn(
        "grid h-10 w-10 shrink-0 place-items-center rounded-control text-[12px] font-semibold",
        plugin.brand_color ? "text-white" : "text-muted-foreground",
      )}
      style={{ backgroundColor: bg }}
    >
      {initials}
    </span>
  );
}

function splitCommaItems(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}
