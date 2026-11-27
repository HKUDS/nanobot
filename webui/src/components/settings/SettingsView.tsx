import { DEFAULT_SKILL_SCOPE, type SkillScope } from "@/lib/skill-events";
import { SettingsPage } from "@/components/settings/SettingsPage";
import type { SettingsExitGuard, SettingsFocusTarget, SettingsSectionKey } from "@/components/settings/contracts";
import { useSettingsController } from "@/components/settings/useSettingsController";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import type { ThemePreference } from "@/hooks/useTheme";
import type { ChatSummary, SettingsPayload, SkillSummary } from "@/lib/types";

export type { SettingsSectionKey } from "@/components/settings/contracts";

interface SettingsViewProps {
  registerExitGuard?: (guard: SettingsExitGuard | null) => void;
  themePreference: ThemePreference;
  initialSection?: SettingsSectionKey;
  focusTarget?: SettingsFocusTarget;
  initialSettings?: SettingsPayload | null;
  showSidebar?: boolean;
  mainNavigationExpanded?: boolean;
  onChangeTheme: (value: ThemePreference) => void;
  onBackToChat: () => void;
  onModelNameChange: (modelName: string | null) => void;
  onSettingsChange?: (payload: SettingsPayload) => void;
  skills?: SkillSummary[];
  skillScope?: SkillScope;
  skillsLoading?: boolean;
  skillsError?: boolean;
  onStartAutomationChat?: (
    content: string,
    images?: SendAttachment[],
    options?: SendOptions,
    modelPreset?: string | null,
  ) => boolean | void | Promise<boolean | void>;
  titleOverrides?: Record<string, string>;
  sessions?: ChatSummary[];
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
  initialSection = "overview",
  focusTarget,
  initialSettings = null,
  showSidebar = true,
  mainNavigationExpanded = false,
  onChangeTheme,
  onBackToChat,
  onModelNameChange,
  onSettingsChange,
  skills = [],
  skillScope = DEFAULT_SKILL_SCOPE,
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
      showSidebar={showSidebar}
      mainNavigationExpanded={mainNavigationExpanded}
      onChangeTheme={onChangeTheme}
      onBackToChat={onBackToChat}
      skillScope={skillScope}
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
