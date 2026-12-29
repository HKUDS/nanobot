import {
  ChevronRight,
  ImageGenerationIcon,
  ModelsIcon,
  VoiceIcon,
  WebSearchIcon,
  type IconComponent,
} from "@/icons";
import { useContext, useEffect, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { HostNavigationContext } from "@/components/remote/HostSwitcher";
import { StarLink } from "@/components/StarPrompt";
import { AboutSettingsView } from "./AboutSettingsView";
import { VersionCheckRowView, type VersionInfoProps } from "./VersionCheckRowView";
import { DEFAULT_TRANSCRIPTION_SETTINGS } from "@/application/settings/editors/capabilities";
import type { SettingsSectionKey } from "@/components/settings/contracts";
import { settingsProviderConfigured } from "@/components/settings/shared/ModelControls";
import {
  SettingsGroup,
  SettingsSectionTitle,
} from "@/components/settings/shared/SettingsControls";
import { TokenUsageCard } from "@/components/settings/TokenUsageCard";
import { ProviderValueLogo } from "@/components/settings/shared/ProviderIcon";
import { providerDisplayLabel } from "@/lib/provider-brand";
import type { SettingsPayload } from "@/lib/types";
import { useUpdateFlow } from "@/providers/UpdateFlowProvider";
import { useVersionCheck } from "@/providers/VersionCheckProvider";

export { AppearanceSettingsView as AppearanceSettings } from "./AppearanceSettingsView";

export function OverviewSettings({
  settings,
  onSelectSection,
  showBrandLogos,
  usageCard,
}: {
  settings: SettingsPayload;
  onSelectSection: (section: SettingsSectionKey) => void;
  showBrandLogos: boolean;
  usageCard?: ReactNode;
}) {
  const { t } = useTranslation();
  const tx = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const status = (enabled: boolean) => enabled
    ? tx("settings.values.enabled", "Enabled")
    : tx("settings.values.disabled", "Disabled");
  const { agent, image_generation: image } = settings;
  const transcription = settings.transcription ?? DEFAULT_TRANSCRIPTION_SETTINGS;
  const provider = agent.resolved_provider ?? agent.provider;
  const configured = settingsProviderConfigured(settings, provider);
  const preset = agent.model_preset === "default" ? null : agent.model_preset;
  const caption = configured
    ? [provider, preset].filter(Boolean).join(" ")
    : [providerDisplayLabel(settings.providers, provider), agent.model].filter(Boolean).join(" ")
      || tx("settings.byok.noConfiguredProviders", "No configured providers");

  function row(section: SettingsSectionKey, Icon: IconComponent, title: string,
    logoProvider: string, value: string, description?: string) {
    return (
      <button
        type="button"
        onClick={() => onSelectSection(section)}
        className="group flex min-h-[68px] w-full select-none items-center gap-3 px-4 py-3.5 text-left transition-[background-color,transform] duration-150 settings-hover first:rounded-t-panel last:rounded-b-panel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-safe:active:scale-[0.995] sm:px-5"
      >
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-control bg-muted text-foreground/82 transition-colors dark:bg-muted/70">
          <Icon className="h-4 w-4" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[14px] font-medium leading-5 text-foreground">{title}</span>
          {description ? <span className="sr-only">{description}</span> : null}
        </span>
        <span className="ml-auto flex min-w-0 max-w-[48%] items-center gap-2">
          {showBrandLogos && <ProviderValueLogo provider={logoProvider} surface="overview" />}
          <span className="truncate text-right text-[13px] leading-5 text-muted-foreground">{value}</span>
          <ChevronRight
            className="h-4 w-4 shrink-0 text-muted-foreground/60 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none"
            aria-hidden
          />
        </span>
      </button>
    );
  }

  return (
    <div className="settings-stack select-none">
      <section className="rounded-panel">
        {usageCard ?? (
          <TokenUsageCard
            usage={settings.usage}
            timeZone={agent.timezone}
            onOpenUsagePage={() => onSelectSection("usage")}
          />
        )}
      </section>

      <section>
        <SettingsSectionTitle>{tx("settings.sections.ai", "AI")}</SettingsSectionTitle>
        <SettingsGroup>
          {row("models", ModelsIcon, tx("settings.overview.model", "Current model"), provider,
            configured ? agent.model : tx("settings.values.notConfigured", "Not configured"), caption)}
        </SettingsGroup>
      </section>

      <section>
        <SettingsSectionTitle>{tx("settings.sections.capabilities", "Capabilities")}</SettingsSectionTitle>
        <SettingsGroup>
          {row("browser", WebSearchIcon, tx("settings.overview.webSearch", "Web search"),
            settings.web_search.provider, status(settings.web.enable))}
          {row("image", ImageGenerationIcon, tx("settings.overview.imageGeneration", "Image generation"),
            image.provider, status(image.enabled))}
          {row("voice", VoiceIcon, tx("settings.overview.voiceInput", "Voice input"),
            transcription.provider, status(transcription.enabled))}
        </SettingsGroup>
      </section>
    </div>
  );
}

export function AboutSettings({ settings, onRequestUpdate: requestUpdate }: { settings: SettingsPayload; onRequestUpdate?: () => void }) {
  const hostPicker = useContext(HostNavigationContext);
  const flow = useUpdateFlow();
  const onRequestUpdate = requestUpdate ?? flow.open;
  const currentVersion = settings.version?.current;
  const currentCommit = settings.version?.commit;
  const environment = settings.environment;
  const reportIssueUrl = new URL("https://github.com/HKUDS/nanobot/issues/new");
  reportIssueUrl.searchParams.set("template", "bug_report.yml");
  const reportedVersion = [currentVersion, currentCommit && `(commit ${currentCommit})`]
    .filter(Boolean).join(" ");
  if (reportedVersion) reportIssueUrl.searchParams.set("version", reportedVersion);
  reportIssueUrl.searchParams.set("channel", "WebSocket");
  if (environment) {
    reportIssueUrl.searchParams.set("python_version", environment.python_version);
    const osName = environment.os === "Darwin" ? "macOS" : environment.os;
    const osVersion = [osName, environment.os_version].filter(Boolean).join(" ");
    reportIssueUrl.searchParams.set("os", environment.architecture
      ? `${osVersion} (${environment.architecture})` : osVersion);
  }
  if (settings.agent.model) reportIssueUrl.searchParams.set("model", settings.agent.model);
  const provider = settings.agent.resolved_provider || settings.agent.provider;
  if (provider) reportIssueUrl.searchParams.set("llm_provider", provider);
  reportIssueUrl.searchParams.set("browser", navigator.userAgent);
  reportIssueUrl.searchParams.set("connection", hostPicker?.kind === "embedded"
    ? "Remote host" : hostPicker ? "Local host" : "Direct WebUI");
  return <AboutSettingsView reportIssueUrl={reportIssueUrl.href}
    versionCheck={<VersionCheckRow currentVersion={currentVersion} currentCommit={currentCommit}
      onRequestUpdate={onRequestUpdate} hasPendingUpdate={flow.pending} />}
    starLink={<StarLink />} />;
}

function VersionCheckRow(props: VersionInfoProps) {
  const { checking, result, check, releaseStatus, canChangeChannel,
    changingChannel, channelError, changeChannel, installationMethod } = useVersionCheck();
  useEffect(() => { void check({ force: false }); }, [check]);

  return <VersionCheckRowView {...props}
    checking={checking} result={result} onCheck={() => void check()}
    installationMethod={installationMethod}
    releaseStatus={releaseStatus} canChangeChannel={canChangeChannel} changingChannel={changingChannel}
    channelError={channelError} onChangeChannel={changeChannel} />;
}
