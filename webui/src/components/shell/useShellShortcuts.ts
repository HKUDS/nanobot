import { useEffect } from "react";
import { matchSidebarShortcut } from "@/lib/sidebar-shortcuts";
import { hasAnyOverlayMounted, hasOpenDialogSurface } from "@/lib/dom-overlays";
import type { SettingsSectionKey } from "@/components/settings/contracts";
import { shellViewForSettingsSection } from "@/shell-route";
import { SettingsView, type ShellNavigation } from "./useShellNavigation";

export function useShellShortcuts(nav: ShellNavigation, newChat: () => void, openOverview: () => void) {
  const { localVisible, route, searchOpen, setSearchOpen, openSettings, onBackToChat, workspace, managing } = nav;
  const { view, activeKey } = route;
  useEffect(() => {
    if (!localVisible || view === "remote") return;
    const actions = {
      newChat,
      search: () => setSearchOpen(open => !open),
      overview: view === "overview" && activeKey ? onBackToChat : openOverview,
      apps: () => openSettings("apps"),
      automations: () => openSettings("automations"),
      settings: () => openSettings(),
    };
    function handleKeyDown(event: KeyboardEvent) {
      const action = matchSidebarShortcut(event);
      if (action) {
        if (hasOpenDialogSurface()) {
          if (action !== "search" || !searchOpen) return;
          setSearchOpen(false);
        } else actions[action]();
        event.preventDefault();
        return;
      }
      if (workspace || event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || hasAnyOverlayMounted()) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.matches("input,textarea,select") || target.isContentEditable)) return;
      event.preventDefault();
      onBackToChat();
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeKey, localVisible, newChat, onBackToChat, openOverview, openSettings, searchOpen, setSearchOpen, view, workspace]);

  // Keyboard shortcuts always open a destination. Clicking its active top-bar item toggles back.
  function toggle(section: SettingsSectionKey) {
    return () => {
      if (!managing && view === shellViewForSettingsSection(section) && (view !== "apps" || route.settingsSection === section)) {
        onBackToChat();
      } else openSettings(section);
    };
  }
  return {
    onOpenSearch: () => setSearchOpen(true),
    onOpenApps: toggle("apps"),
    onOpenSkills: toggle("skills"),
    onOpenChannels: toggle("channels"),
    onOpenAutomations: toggle("automations"),
    onOpenSettings: toggle("overview"),
    onOpenUpdates: () => openSettings("about"),
    onSettingsIntent: () => void SettingsView.preload(),
  };
}
