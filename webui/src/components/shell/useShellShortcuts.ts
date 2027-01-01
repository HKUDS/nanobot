import { useEffect } from "react";
import { useCommandBindings } from "@/hooks/useWorkspaceCommand";
import { matchShortcut, type Command, type Commands } from "@/lib/shortcuts";
import { hasAnyOverlayMounted, hasOpenDialogSurface } from "@/lib/dom-overlays";
import type { SettingsSectionKey } from "@/components/settings/contracts";
import { shellViewForSettingsSection } from "@/shell-route";
import { SettingsView, type ShellNavigation } from "./useShellNavigation";

const topicShortcuts: Command[] = ["archive", "previous", "next", "previousPane", "nextPane"];

function editorTarget(event: KeyboardEvent) {
  const target = event.target instanceof HTMLElement ? event.target : document.activeElement;
  return target instanceof HTMLElement && (target.isContentEditable
    || target.closest('input, textarea, select, [role="textbox"], [contenteditable="true"]')) ? target : null;
}

export function useShellShortcuts(nav: ShellNavigation, newChat: () => void, openOverview: () => void, toggleTheme: () => void) {
  const { localVisible, route, searchOpen, searchMode, openSearch, setSearchOpen, openSettings, onBackToChat, workspace, managing } = nav;
  const { view, activeKey } = route;
  const { scope, commands: local, draft, editing } = useCommandBindings();
  const enabled = localVisible && view !== "remote";
  const commands: Commands = {
    ...local,
    newChat,
    search: () => openSearch("sessions"),
    shortcuts: () => openSearch("shortcuts"),
    overview: view === "overview" && activeKey ? onBackToChat : openOverview,
    apps: () => openSettings("apps"),
    channels: () => openSettings("channels"),
    skills: () => openSettings("skills"),
    automations: () => openSettings("automations"),
    settings: () => openSettings(),
    theme: toggleTheme,
  };
  // Unlike a composer draft, an inline edit cannot be restored after leaving the topic.
  if (editing) {
    for (const id of topicShortcuts) delete commands[id];
    delete commands.detach;
    delete commands.newChat;
    delete commands.overview;
  }
  useEffect(() => {
    if (!enabled) return;
    function handleKeyDown(event: KeyboardEvent) {
      const id = matchShortcut(event);
      if (id) {
        const run = commands[id];
        if (!run) return;
        const editor = editorTarget(event);
        if (event.key === "?" && editor) return;
        if (searchOpen) {
          if (id !== "search" && id !== "shortcuts") return;
          if (searchMode === (id === "search" ? "sessions" : "shortcuts")) setSearchOpen(false);
          else run();
        } else {
          if (hasOpenDialogSurface()) return;
          // The composer takes focus on arrival. Allow topic keys there until a draft starts.
          if (local[id] || id === "shortcuts") {
            if (hasAnyOverlayMounted() || (draft && topicShortcuts.includes(id))) return;
            if (editor && id !== "shortcuts" && id !== "find" && id !== "focus"
              && (!editor.matches("[data-active-composer] textarea") || (draft && id !== "stop"))) return;
          }
          run();
        }
        event.preventDefault();
        return;
      }
      if (workspace || event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || hasAnyOverlayMounted() || editorTarget(event)) return;
      event.preventDefault();
      onBackToChat();
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [commands, draft, enabled, local, onBackToChat, searchMode, searchOpen, setSearchOpen, workspace]);

  // Keyboard shortcuts always open a destination. Clicking its active top-bar item toggles back.
  function toggle(section: SettingsSectionKey) {
    return () => {
      if (!managing && view === shellViewForSettingsSection(section) && (view !== "apps" || route.settingsSection === section)) {
        onBackToChat();
      } else openSettings(section);
    };
  }
  return {
    bind: enabled ? scope : null,
    commands,
    topBar: {
      onOpenSearch: () => openSearch("sessions"),
      onOpenShortcuts: enabled ? commands.shortcuts : undefined,
      onOpenApps: toggle("apps"),
      onOpenSkills: toggle("skills"),
      onOpenChannels: toggle("channels"),
      onOpenAutomations: toggle("automations"),
      onOpenSettings: toggle("overview"),
      onOpenUpdates: () => openSettings("about"),
      onSettingsIntent: () => void SettingsView.preload(),
    },
  };
}
