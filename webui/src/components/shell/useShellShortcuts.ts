import { useEffect } from "react";
import { matchSidebarShortcut } from "@/lib/sidebar-shortcuts";
import { type ShellView } from "@/shell-route";
import { hasAnyOverlayMounted, hasOpenDialogSurface } from "@/lib/dom-overlays";

interface ShellShortcutsOptions {
  localActive: boolean;
  managingConnections: boolean;
  activeKey: string | null;
  view: ShellView;
  sessionSearchOpen: boolean;
  setSessionSearchOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onNewChat: () => void;
  onOpenOverview: () => void;
  onOpenSettings: () => void;
  onOpenApps: () => void;
  onOpenAutomations: () => void;
  onBackToChat: () => void;
}

export function useShellShortcuts({
  localActive, managingConnections, activeKey, view, sessionSearchOpen, setSessionSearchOpen,
  onNewChat, onOpenOverview, onOpenSettings, onOpenApps, onOpenAutomations, onBackToChat,
}: ShellShortcutsOptions) {
  useEffect(() => {
    const actions = {
      newChat: onNewChat,
      search: () => setSessionSearchOpen((open) => !open),
      overview: () => {
        if (view === "overview" && activeKey) onBackToChat();
        else onOpenOverview();
      },
      apps: onOpenApps,
      automations: onOpenAutomations,
      settings: () => onOpenSettings(),
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!localActive) return;
      const action = matchSidebarShortcut(event);
      if (!action) return;
      if (managingConnections || view === "remote") return;
      if (hasOpenDialogSurface()) {
        if (action === "search" && sessionSearchOpen) {
          event.preventDefault();
          setSessionSearchOpen(false);
        }
        return;
      }
      event.preventDefault();
      actions[action]();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeKey, localActive, managingConnections, onBackToChat, onNewChat, onOpenApps, onOpenAutomations, onOpenOverview, onOpenSettings, sessionSearchOpen, view]);

  // Allow Escape to return to chat from secondary surfaces (Settings, Apps, Automations).
  useEffect(() => {
    if (!localActive || managingConnections || view === "chat" || view === "overview" || view === "remote") return;
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== "Escape"
        || event.defaultPrevented
        || event.isComposing
        || event.repeat
        || event.altKey
        || event.ctrlKey
        || event.metaKey
        || event.shiftKey
        || hasAnyOverlayMounted()
      ) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      event.preventDefault();
      onBackToChat();
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [localActive, managingConnections, onBackToChat, view]);
}
