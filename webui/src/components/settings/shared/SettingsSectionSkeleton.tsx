import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { isCapabilitySection, type SettingsSectionKey } from "@/components/settings/contracts";
import { AboutSettingsLayout } from "@/components/settings/overview/AboutSettingsView";
import { SettingsGroup, SettingsRow, StatusPill } from "./SettingsControls";
import { bar, block, SkeletonStatus } from "./SkeletonStatus";
import {
  LANGFUSE_TRACING_FIELD,
  RUNTIME_CONFIG_FIELDS,
  RUNTIME_CONFIG_GROUPS,
  type RuntimeConfigPage,
} from "@/components/settings/system/runtime-config-fields";
import { TokenUsageStudioSkeletonContent } from "@/components/settings/TokenUsageSkeleton";
import { Button } from "@/components/ui/button";
import { ToggleButtonSkeleton } from "@/components/ui/toggle-button";
import { cn } from "@/lib/utils";

const toggle = <ToggleButtonSkeleton />;
const input = bar("h-9 w-full rounded-full");
const fields = {
  switch: toggle,
  input,
  duration: <div className="w-full">{input}{bar("h-2.5 w-4/5 opacity-60", "mt-1.5 flex h-4 items-center")}</div>,
  "idle-timeout": <div className="flex items-center gap-2">{bar("h-9 w-28 rounded-full")}{bar("h-3 w-10")}</div>,
  feature: <>{bar("mr-3 h-3 w-14")}{toggle}</>,
  edit: bar("ml-auto h-9 w-9 rounded-full"),
  text: bar("h-[1lh] w-24 text-ui"),
};
type Control = keyof typeof fields | "segments" | "status" | "langfuse";
type RowSpec = Control | { control: Control; requiresRestart?: boolean };

const fieldRequiresRestart = (path: string) =>
  RUNTIME_CONFIG_FIELDS.some(field => field.path === path && field.requiresRestart);

function Title({ heading, hint }: { heading?: boolean; hint?: boolean }) {
  return bar("h-3 w-24", cn("settings-section-title flex h-5 items-center", heading && "!m-0 !p-0", hint && "touch-target-48"));
}

function RestartBadgePlaceholder() {
  const { t } = useTranslation();
  return (
    <span
      aria-hidden="true"
      className="invisible inline-flex shrink-0 select-none items-center gap-1.5 rounded-full bg-transparent px-2 py-0.5 text-[11px] font-medium leading-4 text-transparent"
    >
      <span>{t("settings.status.requiresRestart", "Requires restart")}</span>
    </span>
  );
}

function Field({ control }: { control: Control }) {
  const { t } = useTranslation();
  if (control === "status") return <StatusPill><span className="text-transparent">{t("settings.sandbox.states.off")}</span></StatusPill>;
  if (control === "segments") return <div className={cn(block, "flex h-[34px] items-center gap-1 rounded-full p-1 text-ui-label text-transparent")}>
    <span className="px-2">{t("settings.values.defaultPermission")}</span>
    <span className="px-2">{t("settings.values.fullAccess")}</span>
  </div>;
  if (control !== "langfuse") return fields[control];
  return <>
    <Button asChild size="sm" variant="outline" className="pointer-events-none rounded-full border-transparent bg-muted-foreground/20 text-transparent">
      <span>{t("settings.observability.install")}</span>
    </Button>
    <span className="ms-3 inline-flex">{toggle}</span>
  </>;
}

function Row({ control, hint, requiresRestart }: { control: Control; hint?: boolean; requiresRestart?: boolean }) {
  const label = control === "langfuse" ? (
    <div className="min-w-0 text-control-label">
      <span className="touch-target-48 inline-flex max-w-full items-center">
        <span className={cn(block, "h-3.5 text-transparent")}>Langfuse</span>
      </span>
    </div>
  ) : (
    <div className="min-w-0">
      {bar("h-3.5 w-32 max-w-full", cn("flex h-5 items-center", hint && "touch-target-48"))}
    </div>
  );
  return <div data-settings-skeleton-row className="settings-row">
    <div className="min-w-0">
      {requiresRestart ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {label}
          <RestartBadgePlaceholder />
        </div>
      ) : label}
    </div>
    <div className="settings-control"><Field control={control} /></div>
  </div>;
}

function Group({ controls, hints, children, titleHint, titleRequiresRestart }: {
  controls?: RowSpec[];
  hints?: boolean;
  children?: ReactNode;
  titleHint?: boolean;
  titleRequiresRestart?: boolean;
}) {
  return <section>
    {titleRequiresRestart ? (
      <div className="settings-section-heading mb-5">
        <Title heading hint={titleHint} />
        <RestartBadgePlaceholder />
      </div>
    ) : (
      <Title hint={titleHint} />
    )}
    <SettingsGroup>
      {controls?.map((item, index) => {
        const { control, requiresRestart } = typeof item === "string" ? { control: item, requiresRestart: false } : item;
        return <Row key={index} control={control} hint={hints && control !== "idle-timeout"} requiresRestart={requiresRestart} />;
      })}
      {children}
    </SettingsGroup>
  </section>;
}

function RuntimeGroups({ page, sandboxSupported }: { page: RuntimeConfigPage; sandboxSupported?: boolean }) {
  const { t } = useTranslation();
  return <>{RUNTIME_CONFIG_GROUPS.filter(group => group.page === page).map(({ id }) => {
    if (id === "chat") return <Group key={id} hints controls={[{ control: "switch", requiresRestart: true }, "segments"]} />;
    if (id === "proxy") return <Group key={id} titleHint titleRequiresRestart={fieldRequiresRestart("network.proxy")}>
      <div className="px-4 py-4 sm:px-5">
        <div data-shared-proxy-skeleton className="w-full space-y-2">
          <div data-proxy-address-skeleton className={cn(block, "h-10 w-full rounded-full")} />
          <div className="flex h-10 items-center justify-between gap-3 px-1">
            {bar("h-3 w-40")}{bar("h-3.5 w-3.5 shrink-0")}
          </div>
        </div>
      </div>
    </Group>;
    if (id === "shell" && sandboxSupported) return <Group key={id} controls={[
      { control: "switch", requiresRestart: fieldRequiresRestart("tools.exec.enable") },
      { control: "input", requiresRestart: fieldRequiresRestart("tools.exec.sandbox") },
      "status",
    ]}>
      <div className="settings-list-inset pb-4 pt-1">
        <div className="flex items-start gap-2 text-ui leading-6">
          {bar("mt-1 h-4 w-4 shrink-0")}
          <p className="text-transparent">{t("settings.sandbox.help.off")}</p>
        </div>
        <p className="mt-2 text-caption leading-5 text-transparent">{t("settings.sandbox.scope")}</p>
      </div>
      {bar("h-3 w-24", "settings-list-inset flex min-h-12 items-center")}
    </Group>;
    const controls = RUNTIME_CONFIG_FIELDS.flatMap<RowSpec>(({ group, path, when, kind, requiresRestart }) => {
      if (group !== id || path === "tools.exec.sandbox_launcher" || (when && when.value !== true)) return [];
      if (kind === "idle-compaction") return ["switch", "idle-timeout"];
      const control: Control = kind === "toggle" || kind === "boolean"
        ? "switch"
        : kind === "list" ? "edit" : kind === "duration" ? "duration" : "input";
      return { control, requiresRestart };
    });
    return <Group key={id} hints controls={controls} />;
  })}</>;
}

export function SettingsSectionSkeleton({ section, showRestart, sandboxSupported }: {
  section: SettingsSectionKey;
  showRestart?: boolean;
  sandboxSupported?: boolean;
}) {
  const { t } = useTranslation();
  const loading = (content: ReactNode) => <SkeletonStatus label={t("settings.status.loading")} className="settings-stack">{content}</SkeletonStatus>;
  if (isCapabilitySection(section)) return loading(<>
    <div className="settings-section-heading"><Title heading /></div>
    {[0, 1, 2, 3].map(index => (
      <SettingsGroup key={index}>
        <Row
          control={index === 3 ? "switch" : "feature"}
          requiresRestart={index === 3 && fieldRequiresRestart("agents.defaults.dream.enabled")}
        />
      </SettingsGroup>
    ))}
  </>);
  switch (section) {
    case "notifications": return loading(<Group>
      <Row control="switch" />
      <div className="settings-list-inset" aria-hidden="true"><div className="border-t border-border/40" /></div>
      <Row control="switch" />
    </Group>);
    case "usage": return loading(<TokenUsageStudioSkeletonContent />);
    case "overview": return loading(<>
      <section className="rounded-panel bg-settings-surface p-6">
        {bar("h-3.5 w-24", "flex h-5 items-center")}
        {bar("h-7 w-20", "mt-2 flex h-9 items-center")}
        {bar("h-3.5 w-3/5", "mt-5 flex h-7 items-center")}
      </section>
      {[1, 3].map(count => <Group key={count}>{Array.from({ length: count }, (_, index) =>
        <div key={index} data-overview-skeleton-row className="flex min-h-[68px] items-center gap-3 px-4 py-3.5 sm:px-5">
          {bar("h-9 w-9 shrink-0 rounded-control")}{bar("h-3.5 w-28")}
          {bar("ml-auto h-3 w-20")}<div className="h-4 w-4" />
        </div>,
      )}</Group>)}
    </>);
    case "models": return loading(<section><Title /><SettingsGroup>
      <div data-model-preset-skeleton className="settings-list-inset grid grid-cols-[auto_minmax(0,1fr)_auto_auto_auto] items-center gap-x-3 py-5 sm:py-6">
        {bar("h-[54.25px] w-[54.25px] shrink-0 rounded-control sm:h-[59.75px] sm:w-[59.75px]")}
        <div className="min-w-0">
          {bar("h-4 w-2/3 sm:h-5", "flex h-[30.25px] items-center sm:h-[35.75px]")}
          {bar("h-3 w-4/5 opacity-60", "mt-1 flex h-5 items-center")}
        </div>
        <div className="text-[13px]"><span className="invisible hidden sm:inline">{t("settings.configure")}</span><div className="h-4 w-4 sm:hidden" /></div>
        <div className="h-4 w-4" />{bar("h-5 w-[38px] shrink-0 rounded-full")}
      </div>
    </SettingsGroup><div className="settings-footer flex items-center justify-between gap-2">
      {bar("h-3 w-20", "flex h-11 items-center sm:h-9")}
      {bar("h-3 w-28", "flex h-11 items-center sm:h-9")}
    </div></section>);
    case "runtime": return loading(<>
      <RuntimeGroups page="runtime" />
      <Group controls={[{ control: "langfuse", requiresRestart: LANGFUSE_TRACING_FIELD.requiresRestart }]} />
      <Group controls={showRestart ? ["text", "text", "input"] : ["text", "text"]} />
    </>);
    case "advanced": return loading(<RuntimeGroups page="advanced" sandboxSupported={sandboxSupported} />);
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
      <SettingsGroup>{[0, 1, 2].map(index => <div key={index} className="settings-list-row flex items-center gap-3">
        {bar("h-4 w-4")}{bar("h-3.5 w-28")}
      </div>)}</SettingsGroup>
    } />);
    default: return loading(null);
  }
}
