import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { isCapabilitySection, type SettingsSectionKey } from "@/components/settings/contracts";
import { AboutSettingsLayout } from "@/components/settings/overview/AboutSettingsView";
import { SettingsGroup, SettingsRow, StatusPill } from "@/components/settings/shared/SettingsControls";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";
import { RUNTIME_CONFIG_FIELDS, RUNTIME_CONFIG_GROUPS, type RuntimeConfigPage } from "@/components/settings/system/runtime-config-fields";
import { Button } from "@/components/ui/button";
import { ToggleButtonSkeleton } from "@/components/ui/toggle-button";
import { cn } from "@/lib/utils";

type Control = "switch" | "input" | "duration" | "idle-timeout" | "segments" | "edit" | "text" | "feature" | "status";
const block = "rounded bg-muted-foreground/20";

function Title({ heading = false, hint = false }: { heading?: boolean; hint?: boolean }) {
  return <div className={cn("settings-section-title flex h-5 items-center", heading && "!m-0 !p-0", hint && "touch-target-48")}>
    <div className={cn(block, "h-3 w-24")} />
  </div>;
}

function LangfuseRow() {
  const { t } = useTranslation();
  // Size both labels from their text so the action wraps at the same width as the live row.
  return <div data-settings-skeleton-row className="settings-row">
    <div><span className="touch-target-48 inline-flex items-center text-control-label">
      <span className={cn(block, "h-3.5 text-transparent")}>Langfuse</span>
    </span></div>
    <div className="settings-control">
      <Button asChild size="sm" variant="outline" className="pointer-events-none rounded-full border-transparent bg-muted-foreground/20 text-transparent">
        <span>{t("settings.observability.install")}</span>
      </Button>
      <span className="ms-3 inline-flex"><ToggleButtonSkeleton /></span>
    </div>
  </div>;
}

function Row({ control, hint = false }: { control: Control; hint?: boolean }) {
  const { t } = useTranslation();
  const toggle = control === "switch" || control === "feature";
  return <div data-settings-skeleton-row className="settings-row">
    <div className={cn("flex h-5 items-center", hint && "touch-target-48")}><div className={cn(block, "h-3.5 w-32 max-w-full")} /></div>
    <div className="settings-control">
      {control === "feature" ? <div className={cn(block, "mr-3 h-3 w-14")} /> : null}
      {control === "status" ? <StatusPill><span className="text-transparent">{t("settings.sandbox.states.off")}</span></StatusPill> : control === "idle-timeout" ? <div className="flex items-center gap-2">
        <div className={cn(block, "h-9 w-28 rounded-full")} /><div className={cn(block, "h-3 w-10")} />
      </div> : control === "segments" ? <div className={cn(block, "flex h-[34px] items-center gap-1 rounded-full p-1 text-ui-label text-transparent")}>
        <span className="px-2">{t("settings.values.defaultPermission")}</span><span className="px-2">{t("settings.values.fullAccess")}</span>
      </div> : control === "duration" ? <div className="w-full"><div className={cn(block, "h-9 w-full rounded-full")} /><div className="mt-1.5 flex h-4 items-center"><div className={cn(block, "h-2.5 w-4/5 opacity-60")} /></div></div> : toggle ? <ToggleButtonSkeleton /> : <div className={cn(block,
        control === "input" ? "h-9 w-full rounded-full"
          : control === "edit" ? "ml-auto h-9 w-9 rounded-full" : "h-[1lh] w-24 text-ui",
      )} />}
    </div>
  </div>;
}

function Group({ controls, hints = false }: { controls: Control[]; hints?: boolean }) {
  return <section><Title /><SettingsGroup>{controls.map((control, index) => <Row key={index} control={control} hint={hints && control !== "idle-timeout"} />)}</SettingsGroup></section>;
}

function ProxyGroup() {
  return <section><Title hint /><SettingsGroup>
    <div className="px-4 py-4 sm:px-5">
      <div data-shared-proxy-skeleton className="w-full space-y-3">
        <div data-proxy-address-skeleton className={cn(block, "h-10 w-full rounded-control")} />
        <div className="flex h-7 items-center justify-between gap-3 py-1">
          <div className={cn(block, "h-3 w-40")} /><div className={cn(block, "h-3.5 w-3.5 shrink-0")} />
        </div>
      </div>
    </div>
  </SettingsGroup></section>;
}

function SandboxGroup() {
  const { t } = useTranslation();
  return <section><Title /><SettingsGroup>
    <Row control="switch" /><Row control="input" /><Row control="status" />
    <div className="settings-list-inset pb-4 pt-1">
      <div className="flex items-start gap-2 text-ui leading-6">
        <div className={cn(block, "mt-1 h-4 w-4 shrink-0")} />
        <p className="text-transparent">{t("settings.sandbox.help.off")}</p>
      </div>
      <p className="mt-2 text-caption leading-5 text-transparent">{t("settings.sandbox.scope")}</p>
    </div>
    <div className="settings-list-inset flex min-h-12 items-center"><div className={cn(block, "h-3 w-24")} /></div>
  </SettingsGroup></section>;
}

function RuntimeGroups({ page, sandboxSupported = false }: { page: RuntimeConfigPage; sandboxSupported?: boolean }) {
  return <>{RUNTIME_CONFIG_GROUPS.filter((group) => group.page === page).map((group) => group.id === "chat"
    ? <Group key={group.id} hints controls={["switch", "segments"]} />
    : group.id === "proxy" ? <ProxyGroup key={group.id} />
    : group.id === "shell" && sandboxSupported ? <SandboxGroup key={group.id} />
    : <Group key={group.id} hints controls={RUNTIME_CONFIG_FIELDS.filter((field) => field.group === group.id && field.path !== "tools.exec.sandbox_launcher" && (!field.when || field.when.value === true)).flatMap<Control>((field) =>
      field.kind === "idle-compaction" ? ["switch", "idle-timeout"] : [
        field.kind === "boolean" || field.kind === "toggle" ? "switch" : field.kind === "list" ? "edit" : field.kind === "duration" ? "duration" : "input",
      ],
    )} />)}</>;
}

export function SettingsSectionSkeleton({ section, showRestart = false, sandboxSupported = false }: { section: SettingsSectionKey; showRestart?: boolean; sandboxSupported?: boolean }) {
  const { t } = useTranslation();
  let content: ReactNode = null;
  if (isCapabilitySection(section)) content = <>
    <div className="settings-section-heading"><Title heading /></div>
    {[0, 1, 2, 3].map((index) => <SettingsGroup key={index}><Row control={index === 3 ? "switch" : "feature"} /></SettingsGroup>)}
  </>;
  else switch (section) {
    case "notifications":
      content = <section><Title /><SettingsGroup>
        <Row control="switch" />
        <div className="settings-list-inset" aria-hidden="true"><div className="border-t border-border/40" /></div>
        <Row control="switch" />
      </SettingsGroup></section>;
      break;
    case "usage":
      content = <>
        <section className="rounded-panel bg-settings-surface p-6">
          <div className="flex items-center justify-between gap-4">
            <div className={cn(block, "h-4 w-28")} />
            <div className={cn(block, "h-7 w-36 rounded-full")} />
          </div>
          <div className="mt-2.5 flex h-8 items-center"><div className={cn(block, "h-7 w-24")} /></div>
          <div className="mt-5 grid grid-cols-12 gap-1.5">
            {Array.from({ length: 24 }, (_, idx) => <div key={idx} className={cn(block, "aspect-square rounded-sm opacity-50")} />)}
          </div>
        </section>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {[0, 1, 2, 3].map((idx) => (
            <div key={idx} className="rounded-panel bg-settings-surface p-4 space-y-2.5">
              <div className={cn(block, "h-3 w-16")} />
              <div className={cn(block, "h-6 w-20")} />
              <div className={cn(block, "h-2.5 w-24 opacity-60")} />
            </div>
          ))}
        </div>
      </>;
      break;
    case "overview":
      content = <>
        <section className="rounded-panel bg-settings-surface p-6">
          <div className="flex h-5 items-center"><div className={cn(block, "h-3.5 w-24")} /></div>
          <div className="mt-2 flex h-9 items-center"><div className={cn(block, "h-7 w-20")} /></div>
          <div className="mt-5 flex h-7 items-center"><div className={cn(block, "h-3.5 w-3/5")} /></div>
        </section>
        {[1, 3].map((count) => <section key={count}><Title /><SettingsGroup>{Array.from({ length: count }, (_, index) =>
          <div key={index} data-overview-skeleton-row className="flex min-h-[68px] items-center gap-3 px-4 py-3.5 sm:px-5">
            <div className={cn(block, "h-9 w-9 shrink-0 rounded-control")} /><div className={cn(block, "h-3.5 w-28")} />
            <div className={cn(block, "ml-auto h-3 w-20")} /><div className="h-4 w-4" />
          </div>,
        )}</SettingsGroup></section>)}
      </>;
      break;
    case "models":
      content = <section><Title /><SettingsGroup>
        <div data-model-preset-skeleton className="settings-list-inset grid grid-cols-[auto_minmax(0,1fr)_auto_auto_auto] items-center gap-x-3 py-5 sm:py-6">
          <div className={cn(block, "h-[54.25px] w-[54.25px] shrink-0 rounded-control sm:h-[59.75px] sm:w-[59.75px]")} />
          <div className="min-w-0"><div className="flex h-[30.25px] items-center sm:h-[35.75px]"><div className={cn(block, "h-4 w-2/3 sm:h-5")} /></div><div className="mt-1 flex h-5 items-center"><div className={cn(block, "h-3 w-4/5 opacity-60")} /></div></div>
          <div className="text-[13px]"><span className="invisible hidden sm:inline">{t("settings.configure")}</span><div className="h-4 w-4 sm:hidden" /></div>
          <div className="h-4 w-4" /><div className={cn(block, "h-5 w-[38px] shrink-0 rounded-full")} />
        </div>
      </SettingsGroup><div className="settings-footer flex items-center justify-between gap-2"><div className="flex h-11 items-center sm:h-9"><div className={cn(block, "h-3 w-20")} /></div><div className="flex h-11 items-center sm:h-9"><div className={cn(block, "h-3 w-28")} /></div></div></section>;
      break;
    case "runtime":
      content = <><RuntimeGroups page="runtime" /><section><Title /><SettingsGroup><LangfuseRow /></SettingsGroup></section><Group controls={showRestart ? ["text", "text", "input"] : ["text", "text"]} /></>;
      break;
    case "advanced":
      content = <RuntimeGroups page="advanced" sandboxSupported={sandboxSupported} />;
      break;
    case "about":
      content = <AboutSettingsLayout starLink={null} versionCheck={
        <SettingsGroup><SettingsRow title={
          <div className="flex h-5 items-center gap-2.5">
            <span className={cn(block, "h-3.5 text-transparent")}>{t("settings.about.version")}</span>
            <span className={cn(block, "h-3 text-[13px] font-normal text-transparent opacity-70")}>nanobot</span>
          </div>
        }><div className="flex items-center gap-2">
          <div className="flex items-center gap-1 text-[13px] leading-5"><span className={cn(block, "h-3.5 w-3.5")} /><span className={cn(block, "text-transparent")}>{t("settings.about.upToDate")}</span></div>
          <div className={cn(block, "touch-target-48 h-8 w-8 rounded-full")} />
        </div></SettingsRow></SettingsGroup>
      } links={
        <SettingsGroup>{[0, 1, 2].map((index) => <div key={index} className="settings-list-row flex items-center gap-3"><div className={cn(block, "h-4 w-4")} /><div className={cn(block, "h-3.5 w-28")} /></div>)}</SettingsGroup>
      } />;
      break;
  }
  return <SkeletonStatus label={t("settings.status.loading")} className="settings-stack">{content}</SkeletonStatus>;
}
