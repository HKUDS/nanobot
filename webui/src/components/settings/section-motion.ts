import { isAppsSection, type SettingsSectionKey } from "@/components/settings/contracts";

const APPS_TAB_ORDER: readonly SettingsSectionKey[] = ["apps", "skills", "channels"];

export type SettingsSectionMotionMode = "overview-drill" | "section-enter";

export interface CatalogBodyTransitionState {
  readonly animate: boolean;
  readonly direction: 1 | -1;
}

export interface SettingsSectionMotionState {
  readonly section: SettingsSectionKey;
  readonly showSidebar: boolean;
  readonly groupKey: string;
  readonly mode: SettingsSectionMotionMode;
  readonly direction: 1 | -1;
  readonly catalogBodyTransition: CatalogBodyTransitionState;
}

function classifySection(
  section: SettingsSectionKey,
  showSidebar: boolean,
): { groupKey: string; mode: SettingsSectionMotionMode } {
  if (isAppsSection(section)) {
    return {
      groupKey: "apps",
      mode: "section-enter",
    };
  }
  if (showSidebar && (section === "overview" || section === "usage")) {
    return {
      groupKey: "overview-drill",
      mode: "overview-drill",
    };
  }
  return {
    groupKey: section,
    mode: "section-enter",
  };
}

export function createSettingsSectionMotionState(
  section: SettingsSectionKey,
  showSidebar: boolean,
): SettingsSectionMotionState {
  const { groupKey, mode } = classifySection(section, showSidebar);
  return {
    section,
    showSidebar,
    groupKey,
    mode,
    direction: 1,
    catalogBodyTransition: { animate: false, direction: 1 },
  };
}

export function nextSettingsSectionMotionState(
  current: SettingsSectionMotionState,
  section: SettingsSectionKey,
  showSidebar: boolean,
): SettingsSectionMotionState {
  if (current.section === section && current.showSidebar === showSidebar) {
    return current;
  }
  const { groupKey, mode } = classifySection(section, showSidebar);
  const prevAppsIdx = APPS_TAB_ORDER.indexOf(current.section);
  const nextAppsIdx = APPS_TAB_ORDER.indexOf(section);
  const switchedApps = prevAppsIdx >= 0 && nextAppsIdx >= 0 && current.section !== section;

  let direction: 1 | -1 = current.section === section ? current.direction : 1;
  if (switchedApps) {
    direction = nextAppsIdx >= prevAppsIdx ? 1 : -1;
  } else if (current.section === "overview" && section === "usage") {
    direction = 1;
  } else if (current.section === "usage" && section === "overview") {
    direction = -1;
  }

  return {
    section,
    showSidebar,
    groupKey,
    mode,
    direction,
    catalogBodyTransition: {
      animate: switchedApps,
      direction: switchedApps ? direction : 1,
    },
  };
}
