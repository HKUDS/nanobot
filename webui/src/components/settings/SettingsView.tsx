import { SettingsPage } from "@/components/settings/SettingsPage";
import type { SettingsExitGuard, SettingsFocusTarget, SettingsSectionKey } from "@/components/settings/contracts";
import { useSettingsController } from "@/components/settings/useSettingsController";
import type { SendAttachment, SendOptions } from "@/hooks/useNanobotStream";
import type { ThemePreference } from "@/hooks/useTheme";
import type { ChatSummary, SettingsPayload, SkillSummary, WebUIExtensionSummary } from "@/lib/types";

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
  skillsLoading?: boolean;
  skillsError?: boolean;
  extensions?: WebUIExtensionSummary[];
  onOpenExtension?: (extensionId: string) => void;
  onToggleExtension?: (extensionId: string, enabled: boolean) => Promise<void> | void;
  onEditExtension?: (extensionId: string, config: Record<string, unknown>) => Promise<void> | void;
  onDeleteExtension?: (extensionId: string) => Promise<void> | void;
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
  skillsLoading = false,
  skillsError = false,
  extensions = [],
  onOpenExtension,
  onToggleExtension,
  onEditExtension,
  onDeleteExtension,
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
      skills={skills}
      skillsLoading={skillsLoading}
      skillsError={skillsError}
      extensions={extensions}
      onOpenExtension={onOpenExtension}
      onToggleExtension={onToggleExtension}
      onEditExtension={onEditExtension}
      onDeleteExtension={onDeleteExtension}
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
