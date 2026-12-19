import { SettingsPage } from "@/components/settings/SettingsPage";
import type { SettingsExitGuard, SettingsFocusTarget, SettingsSectionKey } from "@/components/settings/contracts";
import { useSettingsController } from "@/components/settings/useSettingsController";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import type { ThemePreference } from "@/hooks/useTheme";
import type { ChatSummary, SettingsPayload, SkillSummary } from "@/lib/types";
import type { ShellPluginViewTarget } from "@/shell-route";

export type { SettingsSectionKey } from "@/components/settings/contracts";

interface SettingsViewProps {
  registerExitGuard?: (guard: SettingsExitGuard | null) => void;
  themePreference: ThemePreference;
  resolvedTheme?: "light" | "dark";
  initialSection?: SettingsSectionKey;
  focusTarget?: SettingsFocusTarget;
  pluginView?: ShellPluginViewTarget | null;
  onOpenPluginView?: (pluginName: string, viewId: string) => void;
  onClosePluginView?: () => void;
  initialSettings?: SettingsPayload | null;
  showSidebar?: boolean;
  mainNavigationExpanded?: boolean;
  onChangeTheme: (value: ThemePreference) => void;
  onBackToChat: () => void;
  onModelNameChange: (modelName: string | null) => void;
  onSettingsChange?: (payload: SettingsPayload) => void;
  skills?: SkillSummary[];
  skillsLoading?: boolean;
  skillsError?: boolean;
  onStartAutomationChat?: (
    content: string,
    images?: SendAttachment[],
    options?: SendOptions,
    modelPreset?: string | null,
  ) => boolean | void | Promise<boolean | void>;
  titleOverrides?: Record<string, string>;
  sessions?: readonly ChatSummary[];
  onSectionChange?: (section: SettingsSectionKey) => void;
  onLogout?: () => void;
  onRestart?: () => void;
  onNativeEngineRestart?: () => Promise<string>;
  isRestarting?: boolean;
  hostChromeInset?: boolean;
  hideHostSwitcher?: boolean;
  hideBackButton?: boolean;
}

export function SettingsView({
  registerExitGuard,
  themePreference,
  resolvedTheme = "light",
  initialSection = "overview",
  focusTarget,
  pluginView = null,
  onOpenPluginView,
  onClosePluginView,
  initialSettings = null,
  showSidebar = true,
  mainNavigationExpanded = false,
  onChangeTheme,
  onBackToChat,
  onModelNameChange,
  onSettingsChange,
  skills = [],
  skillsLoading = false,
  skillsError = false,
  onStartAutomationChat,
  titleOverrides,
  sessions,
  onSectionChange,
  onLogout,
  onRestart,
  onNativeEngineRestart,
  isRestarting = false,
  hostChromeInset = false,
  hideHostSwitcher = false,
  hideBackButton = false,
}: SettingsViewProps) {
  const controller = useSettingsController({
    initialSection,
    initialSettings,
    onModelNameChange,
    onBackToChat,
    onSettingsChange,
    onSectionChange,
    onRestart,
    onNativeEngineRestart,
  });

  return (
    <SettingsPage
      registerExitGuard={registerExitGuard}
      focusTarget={focusTarget}
      controller={controller}
      themePreference={themePreference}
      resolvedTheme={resolvedTheme}
      pluginView={pluginView}
      onOpenPluginView={onOpenPluginView}
      onClosePluginView={onClosePluginView}
      showSidebar={showSidebar}
      mainNavigationExpanded={mainNavigationExpanded}
      onChangeTheme={onChangeTheme}
      onBackToChat={onBackToChat}
      skills={skills}
      skillsLoading={skillsLoading}
      skillsError={skillsError}
      onStartAutomationChat={onStartAutomationChat}
      titleOverrides={titleOverrides}
      sessions={sessions}
      onLogout={onLogout}
      isRestarting={isRestarting}
      hostChromeInset={hostChromeInset}
      hideHostSwitcher={hideHostSwitcher}
      hideBackButton={hideBackButton}
    />
  );
}
