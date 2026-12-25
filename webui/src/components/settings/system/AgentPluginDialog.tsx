import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { PauseCircle, PlayCircle, Server, ShieldCheck } from "@/icons";
import { Button } from "@/components/ui/button";
import type { McpPresetInfo } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  APPS_DIALOG_CARD_CLASS, APPS_DIALOG_FOOTER_CLASS, ActionIcon, AppsDialog, AppsInventory, DocsLink, InventoryPreview,
} from "./apps-dialog-primitives";
import { appInitials, hasActionKey } from "./systemSettingsHelpers";

type AgentPluginTab = "overview" | "skills";

export function AgentPluginDialog({ plugin, open, actionKey, icon, onOpenChange, onAction }: {
  plugin: McpPresetInfo;
  open: boolean;
  actionKey: string | null;
  icon?: ReactNode;
  onOpenChange: (open: boolean) => void;
  onAction: (action: "enable" | "disable", name: string) => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<AgentPluginTab>("overview");
  const [query, setQuery] = useState("");
  const enabled = Boolean(plugin.enabled);
  const action = enabled ? "disable" : "enable";
  const busy = hasActionKey(actionKey, `${action}:${plugin.name}`);
  const description = plugin.description || plugin.note || plugin.display_name;
  const skills = plugin.plugin_skills ?? [];
  const skillsLabel = t("settings.apps.pluginSkills", "Skills");
  const showSkills = !!skills.length && tab === "skills";
  const tabs: { value: AgentPluginTab; label: string; count?: number }[] = [
    { value: "overview", label: t("settings.mcp.overviewTab", "Overview") },
  ];
  if (skills.length) tabs.push({ value: "skills", label: skillsLabel, count: skills.length });
  const openSkills = () => setTab("skills");
  const fallback = (
    <span
      className={cn(
        "grid h-10 w-10 shrink-0 place-items-center rounded-control text-[12px] font-semibold",
        plugin.brand_color ? "text-white" : "text-muted-foreground",
      )}
      style={{ backgroundColor: plugin.brand_color || "hsl(var(--muted))" }}
    >
      {appInitials(plugin)}
    </span>
  );
  const footer = (
    <div className={APPS_DIALOG_FOOTER_CLASS}>
      <div className="flex min-w-0 items-center gap-2 text-[12px] text-muted-foreground">
        <code className="truncate font-mono select-text">{plugin.name.replace(/^plugin-/, "")}</code>
        {plugin.version && (
          <span className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-0.5 font-mono text-[11px] font-medium leading-none text-muted-foreground dark:bg-white/[0.08]">
            v{plugin.version.replace(/^v/i, "")}
          </span>
        )}
      </div>
      <Button
        type="button"
        variant={enabled ? "outline" : "default"}
        disabled={busy}
        onClick={() => {
          onOpenChange(false);
          onAction(action, plugin.name);
        }}
        className={cn("h-9 shrink-0 rounded-full ps-3.5 pe-4 text-[13px] font-semibold", enabled && "bg-background")}
      >
        <ActionIcon busy={busy} icon={enabled ? PauseCircle : PlayCircle} />
        {t(enabled ? "settings.nanobotFeatures.disable" : "settings.nanobotFeatures.enable")}
      </Button>
    </div>
  );

  const servers = pluginItems(plugin.plugin_servers, plugin.connection_summary);
  const permissions = pluginItems(plugin.permissions, plugin.requires);
  const category = plugin.category !== "Plugin" && plugin.category;
  return (
    <AppsDialog
      plugin
      open={open}
      onOpenChange={onOpenChange}
      icon={icon ?? fallback}
      title={plugin.display_name}
      description={description}
      statusLabel={t(enabled ? "settings.values.enabled" : "settings.values.disabled")}
      statusTone={enabled ? "success" : "neutral"}
      tab={showSkills ? "skills" : "overview"}
      tabs={tabs}
      tabsLabel={t("settings.apps.pluginTabs", "Agent Plugin sections")}
      onTabChange={setTab}
      pinned={showSkills}
      footer={footer}
    >
      {showSkills ? (
        <AppsInventory kind="skills" entries={skills} enabled={enabled} query={query} onQueryChange={setQuery} />
      ) : (
        <div className="space-y-3.5">
          <section className={cn(APPS_DIALOG_CARD_CLASS, "px-4 py-3.5")}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <h3 className="text-[13px] font-semibold text-foreground">{t("settings.mcp.about", "About")}</h3>
                {category && (
                  <span className="rounded-full bg-foreground/[0.055] px-2 py-0.5 text-[11px] font-medium leading-none text-muted-foreground dark:bg-white/[0.08]">
                    {category}
                  </span>
                )}
              </div>
              <DocsLink url={plugin.docs_url} plugin />
            </div>
            <p className="mt-1.5 max-w-[62ch] text-[13.5px] leading-[1.55] text-muted-foreground">{description}</p>
          </section>
          <InventoryPreview label={skillsLabel} names={skills.slice(0, 4).map(skill => skill.name)}
            count={skills.length} onViewAll={openSkills} />
          {servers.length > 0 && (
            <section className="rounded-floating bg-muted/45 px-4 py-3.5">
              <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                <Server className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                <span>{t("settings.apps.pluginServers", "MCP servers")}</span>
              </h3>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {servers.map(server => (
                  <code key={server} className="max-w-full truncate rounded-full bg-background px-3 py-1 font-mono text-[12.5px] text-foreground/80">
                    {server}
                  </code>
                ))}
              </div>
            </section>
          )}
          {permissions.length > 0 && (
            <section className={cn(APPS_DIALOG_CARD_CLASS, "overflow-hidden")}>
              <div className="flex items-center justify-between gap-2 border-b border-foreground/[0.06] bg-foreground/[0.02] px-4 py-2 dark:border-white/[0.07] dark:bg-white/[0.02]">
                <h3 className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-foreground">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="truncate">{t("settings.apps.pluginPermissions")}</span>
                </h3>
                <span aria-hidden className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[11px] font-medium leading-none tabular-nums text-muted-foreground dark:bg-white/[0.08]">
                  {permissions.length}
                </span>
              </div>
              <ul>
                {permissions.map((permission, index) => (
                  <li key={`${index}:${permission}`} className="flex items-start gap-2.5 border-b border-foreground/[0.055] px-4 py-2 last:border-b-0 dark:border-white/[0.06]">
                    <span aria-hidden className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-foreground/30 dark:bg-white/30" />
                    <span className="min-w-0 flex-1 select-text text-[13px] leading-5 text-foreground/85">{permission}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </AppsDialog>
  );
}

function pluginItems(items: string[] | undefined, fallback: string) {
  return items?.length ? items : (fallback || "").split(",").map(item => item.trim()).filter(Boolean);
}
