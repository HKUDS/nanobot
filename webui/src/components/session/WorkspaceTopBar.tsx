import { type MouseEvent, type ReactNode, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  AppsIcon,
  ArchiveIcon,
  ArchiveRestore,
  ArrowLeft,
  AutomationsIcon,
  CalendarClock,
  Check,
  ChevronRight,
  Columns2,
  ComposeIcon,
  CornerDownRight,
  Globe2,
  MessageCircleMore,
  MoreHorizontal,
  Pencil,
  PromptNavigationIcon,
  SearchIcon,
  SettingsIcon,
  SkillsIcon,
  X,
} from "@/icons";
import { ThemeToggleIcon } from "@/components/icons/ThemeToggleIcon";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import { SidebarTopicRename } from "@/components/SidebarTopicRename";
import { UpdateNotice } from "@/components/UpdateNotice";
import { HostNavigationContext } from "@/components/remote/host-navigation";
import { LazyHostSwitcher, LazyHostSwitcherMenuItem, LazyHostSwitcherSheet } from "@/components/remote/LazyHostSwitcher";
import { MutedHandleBadge, SessionStatusDot } from "@/components/session/SessionVisuals";
import { ActiveDialoguesPanel } from "@/components/session/ActiveDialoguesPanel";
import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
import type { SettingsSectionKey } from "@/components/settings/contracts";
import { currentLocale, setAppLanguage } from "@/i18n";
import { persistLocale, supportedLocales } from "@/i18n/config";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { AnimatePresence, m } from "motion/react";
import { HoverHint } from "@/components/ui/hover-hint";
import { MOTION_EASE } from "@/components/ui/motion-presets";
import { BlurMorph, RollingNumber, SegmentedHighlight, useMotionAllowed } from "@/components/ui/motion-primitives";
import {
  type EnrichedSession,
  isChannelWorkspace,
  type OverviewScope,
  type SessionIntelligenceSnapshot,
} from "@/lib/session-intelligence";
import { deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import { sidebarShortcutAria, sidebarShortcutLabel } from "@/lib/sidebar-shortcuts";
import type { UpdateMethod } from "@/lib/endpoints/updates";
import { resolveParentSession } from "@/lib/subagent-tasks";
import type { ChatSummary, SessionHandle } from "@/lib/types";
import type { ShellView } from "@/shell-route";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform = navigator.platform || "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

function MenuSessionHandle({ handle }: { handle?: SessionHandle | null }) {
  if (!handle) return null;
  return (
    <SessionHandleLabel id={handle.id} className="max-w-24 shrink-0 truncate font-mono text-[11px] font-normal">
      @{handle.name}
    </SessionHandleLabel>
  );
}

function BreadcrumbMenuChevron() {
  return <ChevronRight className="h-3.5 w-3.5 transition-transform duration-150 motion-reduce:transition-none ease-out group-data-[state=open]/crumb:rotate-90" />;
}

function BreadcrumbMenu({ label, open, onOpenChange, className, testId, children }: {
  label: string; open: boolean; onOpenChange: (open: boolean) => void;
  className: string; testId?: string; children: ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [offset, setOffset] = useState(0);
  return <DropdownMenu modal={false} open={open} onOpenChange={next => {
    const button = trigger.current;
    const capsule = button?.closest(".liquid-glass-capsule");
    if (next && button && capsule) setOffset(capsule.getBoundingClientRect().left - button.getBoundingClientRect().left);
    onOpenChange(next);
  }}>
    <DropdownMenuTrigger asChild>
      <button type="button" ref={trigger} aria-label={label} data-testid={testId}
        className="host-no-drag touch-target-hit group/crumb inline-flex h-6 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground/70 hover:text-foreground data-[state=open]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <BreadcrumbMenuChevron />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" alignOffset={offset} sideOffset={8} className={className}
      data-testid={testId && `${testId}-popover`}>{children}</DropdownMenuContent>
  </DropdownMenu>;
}

function dragWindowFromBackground(event: MouseEvent<HTMLElement>) {
  if (event.button !== 0 || !event.nativeEvent.isTrusted || event.target !== event.currentTarget) return;
  const drag = window.webkit?.messageHandlers?.nanobotTitlebarDrag;
  if (!drag) return;
  event.preventDefault();
  drag.postMessage(null);
}

export interface WorkspaceTopBarProps {
  view: ShellView;
  activeSettingsSection?: SettingsSectionKey;
  intelligence: SessionIntelligenceSnapshot;
  activeDialogues: readonly ActiveDialogue[];
  mobile: boolean;
  temporarySessions?: ChatSummary[];
  activeSession: EnrichedSession | null;
  activeTemporaryTitle: string | null;
  activeTemporaryKey?: string | null;
  visibleSessionKeys: ReadonlySet<string>;
  groupPanes?: readonly EnrichedSession[];
  theme: "light" | "dark";
  hostChromeInset?: boolean;
  availableUpdate?: {
    version: string;
    onDismiss: () => void;
    onRequestUpdate?: () => void;
    installationMethod?: UpdateMethod | null;
  };
  onOpenOverview: (scope: OverviewScope) => void;
  onBackToChat?: () => void;
  onSelectSession: (key: string) => void;
  onTogglePinActiveDialogue?: (key: string, pinned: boolean) => void;
  onDetachPane?: (key: string) => void;
  onCloseTemporaryChat?: (key: string) => void;
  onRequestRename: (key: string, title: string) => Promise<void>;
  onNewChat: () => void;
  onNewChatInProject?: (projectPath?: string, projectName?: string) => void;
  onArchiveSession: (key: string, archive: boolean) => void;
  onDismissNewChat?: () => void;
  onOpenSearch: () => void;
  onOpenApps: () => void;
  onOpenSkills?: () => void;
  onOpenChannels?: () => void;
  onOpenAutomations: () => void;
  onOpenSettings: () => void;
  onOpenUpdates?: () => void;
  onOverviewIntent?: () => void;
  onSettingsIntent?: () => void;
  onToggleTheme: () => void;
  onThreadActionsHostChange?: (element: HTMLDivElement | null) => void;
  onGoalHostChange?: (element: HTMLDivElement | null) => void;
}

export function WorkspaceTopBar({
  view,
  activeSettingsSection,
  intelligence,
  activeDialogues,
  mobile,
  temporarySessions = [],
  activeSession,
  activeTemporaryTitle,
  activeTemporaryKey,
  visibleSessionKeys,
  groupPanes,
  theme,
  hostChromeInset = false,
  availableUpdate,
  onOpenOverview,
  onBackToChat,
  onSelectSession,
  onTogglePinActiveDialogue,
  onDetachPane,
  onCloseTemporaryChat,
  onRequestRename,
  onNewChat,
  onNewChatInProject,
  onArchiveSession,
  onDismissNewChat,
  onOpenSearch,
  onOpenApps,
  onOpenSkills,
  onOpenChannels,
  onOpenAutomations,
  onOpenSettings,
  onOpenUpdates,
  onOverviewIntent,
  onSettingsIntent,
  onToggleTheme,
  onThreadActionsHostChange,
  onGoalHostChange,
}: WorkspaceTopBarProps) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const hostPicker = useContext(HostNavigationContext);
  const apple = isApplePlatform();
  const [rootMenuOpen, setRootMenuOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [compactPaneMenuOpen, setCompactPaneMenuOpen] = useState(false);
  const [globalMenuOpen, setGlobalMenuOpen] = useState(false);
  const [hostSheetOpen, setHostSheetOpen] = useState(false);
  const [hasPromptNavigator, setHasPromptNavigator] = useState(false);
  const [hasSessionInfo, setHasSessionInfo] = useState(false);
  const [activeDialoguesPinned, setActiveDialoguesPinned] = useState(false);
  const leftCapsuleRef = useRef<HTMLDivElement>(null);
  const backCapsuleRef = useRef<HTMLButtonElement>(null);
  const detailCapsuleRef = useRef<HTMLDivElement>(null);
  const rightCapsuleRef = useRef<HTMLDivElement>(null);
  const threadActionsHostRef = useRef<HTMLDivElement | null>(null);
  const setThreadActionsHost = (element: HTMLDivElement | null) => {
    threadActionsHostRef.current = element;
    onThreadActionsHostChange?.(element);
  };

  const inChat = view === "chat";
  const visiblePanes = Array.from(visibleSessionKeys).flatMap(key => intelligence.byKey.get(key) ?? []);
  const activeGroupPanes = groupPanes && groupPanes.length > 0 ? groupPanes : visiblePanes;
  const isSplitChat = inChat && !mobile && visiblePanes.length > 1;
  const isCompactSplitChat = inChat && mobile && activeGroupPanes.length > 1;
  const activeKey = activeSession?.session.key ?? null;
  const renameKey = activeSession?.session.kind === "channel" ? null : activeKey;
  const activeGroupIndex = Math.max(0, activeGroupPanes.findIndex(pane => pane.session.key === activeKey));

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const pendingMenuRename = useRef<string | null>(null);
  const globalMenuButton = useRef<HTMLButtonElement>(null);
  if (editingKey && (!inChat || editingKey !== renameKey)) setEditingKey(null);
  const editing = editingKey !== null && editingKey === renameKey;
  const editor = editing && activeSession && (
    <div className="host-no-drag relative min-w-0 max-w-md flex-1 leading-normal [&_[role=alert]]:absolute [&_[role=alert]]:rounded-md [&_[role=alert]]:bg-background">
      <SidebarTopicRename key={editingKey} title={activeSession.title}
        onSave={title => onRequestRename(editingKey, title)}
        onClose={reason => {
          setEditingKey(current => current === editingKey ? null : current);
          if ((mobile && reason !== "outside") || reason === "cancel") {
            requestAnimationFrame(() => (mobile ? globalMenuButton : renameButton).current?.focus());
          }
        }} />
    </div>
  );
  function sessionTitle(pane: EnrichedSession) {
    const key = pane.session.key;
    const current = key === activeKey;
    if (current && !renameKey) return <span key={key} className="min-w-0 truncate font-medium text-foreground/90">{pane.title}</span>;
    if (isSplitChat) {
      return (
        <div
          key={key}
          className={cn(
            "group/pane host-no-drag relative isolate inline-flex h-7 max-w-[10.5rem] min-w-0 items-center gap-0.5 rounded-full transition-colors xl:max-w-[13.5rem]",
            onDetachPane ? "ps-3 pe-1" : "px-3",
            current
              ? "text-foreground"
              : "text-muted-foreground/75 hover:bg-foreground/[0.045] hover:text-foreground dark:hover:bg-white/[0.06]",
          )}
        >
          {current ? (
            <SegmentedHighlight
              layoutId="topbar-split-pill"
              className="pointer-events-none absolute inset-0 -z-[1] rounded-full bg-foreground/[0.075] dark:bg-white/[0.11]"
            />
          ) : null}
          <HoverHint content={t("chat.doubleClickRename")} side="bottom" enabled={current}>
            <button
              type="button"
              ref={current ? renameButton : undefined}
              aria-current={current ? "page" : undefined}
              aria-keyshortcuts={current ? "F2" : undefined}
              aria-label={current ? `${t("chat.rename")}: ${pane.title}` : undefined}
              className={cn(
                "min-w-0 flex-1 select-none truncate rounded-sm text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                current ? "cursor-text font-medium text-foreground" : "cursor-pointer",
              )}
              onClick={event => {
                if (!current) onSelectSession(key);
                else if (event.detail === 0) setEditingKey(key);
              }}
              onDoubleClick={() => { if (current) setEditingKey(key); }}
              onKeyDown={event => { if (current && event.key === "F2") { event.preventDefault(); setEditingKey(key); } }}
            >
              {pane.title}
            </button>
          </HoverHint>
          {onDetachPane ? (
            <HoverHint
              content={t("workbench.detachPaneHint", { defaultValue: "Remove from split (keeps topic)" })}
              side="bottom"
            >
              <button
                type="button"
                data-testid={`topbar-detach-pane-${key}`}
                aria-label={t("workbench.detachPaneNamed", { defaultValue: "Remove {{title}} from split", title: pane.title })}
                onClick={(event) => {
                  event.stopPropagation();
                  onDetachPane(key);
                }}
                className={cn(
                  "icon-action inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground/70 transition-[opacity,background-color,color,scale] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.08] hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.12]",
                  current ? "opacity-80" : "opacity-75 media-hover:opacity-0 media-hover:group-hover/pane:opacity-100 group-focus-within/pane:opacity-100",
                )}
              >
                <X className="h-3 w-3" aria-hidden />
              </button>
            </HoverHint>
          ) : null}
        </div>
      );
    }
    return <HoverHint key={key} content={t("chat.doubleClickRename")} side="bottom" enabled={current}>
      <button type="button" ref={current ? renameButton : undefined}
        aria-keyshortcuts={current ? "F2" : undefined}
        aria-label={current ? `${t("chat.rename")}: ${pane.title}` : undefined}
        className={cn("host-no-drag h-7 min-w-0 select-none truncate rounded-sm text-start",
          current ? "cursor-text font-medium text-foreground/90" : "text-muted-foreground/70 hover:text-foreground")}
        onClick={event => {
          if (!current) onSelectSession(key);
          else if (event.detail === 0) setEditingKey(key);
        }}
        onDoubleClick={() => { if (current) setEditingKey(key); }}
        onKeyDown={event => { if (current && event.key === "F2") { event.preventDefault(); setEditingKey(key); } }}
      >{pane.title}</button>
    </HoverHint>;
  }

  const archiveActive = inChat && activeSession && (activeSession.archived
    || (activeSession.attention !== "running" && activeSession.attention !== "recovery"))
    ? () => onArchiveSession(activeSession.session.key, !activeSession.archived) : onDismissNewChat;
  const archiveLabel = t(activeSession?.archived ? "chat.unarchive" : "workspace.navigation.archiveSession");
  const ArchiveActionIcon = activeSession?.archived ? ArchiveRestore : ArchiveIcon;

  const homeHintLabel = t("workspace.navigation.home");
  const themeToggleLabel = theme === "dark"
    ? t("workspace.navigation.lightMode")
    : t("workspace.navigation.darkMode");

  const channelChat = activeSession?.session.kind === "channel";
  const parentProvenance = useMemo(() => {
    const parent = activeSession?.session.parentSessionKey
      ? intelligence.byKey.get(activeSession.session.parentSessionKey)
      : null;
    return resolveParentSession(
      activeSession?.session,
      parent ? { handle: parent.session.handle, title: parent.title } : null,
    );
  }, [activeSession, intelligence.byKey]);
  const onUnifiedHero = view === "overview" || (inChat && !activeSession && !activeTemporaryTitle);
  const showNewChatButton = !onUnifiedHero && !(inChat && channelChat);
  const canJumpToTopics = onUnifiedHero && (intelligence.open.length > 0 || temporarySessions.length > 0);
  const activeScope: OverviewScope = activeSession ? { projectId: activeSession.project.id } : "all";
  const currentProjectSessions = useMemo(() => {
    if (!activeSession) return intelligence.open.filter(item => item.session.kind !== "channel");
    return intelligence.projects.find(group => group.project.id === activeSession.project.id)?.openSessions ?? [];
  }, [activeSession, intelligence.open, intelligence.projects]);

  const otherSessions = currentProjectSessions.filter(item => item.session.key !== activeKey).slice(0, 20);
  const otherTemporarySessions = channelChat ? [] : temporarySessions.filter(item => item.key !== activeTemporaryKey);
  const hasSwitchTarget = otherSessions.length > 0 || otherTemporarySessions.length > 0;
  if (switcherOpen && !hasSwitchTarget) setSwitcherOpen(false);

  const sessionMenuItem = (item: EnrichedSession) => {
    const isCurrent = item.session.key === activeKey;
    return (
      <DropdownMenuItem
        key={item.session.key}
        textValue={item.title}
        onSelect={() => onSelectSession(item.session.key)}
        className={cn(isCurrent && "font-medium text-foreground")}
      >
        <MenuSessionHandle handle={item.session.handle} />
        <span className="min-w-0 flex-1 truncate">{item.title}</span>
        {item.attention !== "idle" ? <SessionStatusDot state={item.attention} size="sm" /> : null}
        {isCurrent ? <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden /> : null}
      </DropdownMenuItem>
    );
  };

  const startNewTopicInProject = (project: EnrichedSession["project"] | null) => {
    if (project && !project.isGeneral && project.path) {
      if (onNewChatInProject) onNewChatInProject(project.path, project.name);
      else onNewChat();
      return;
    }
    if (project && onNewChatInProject) {
      onNewChatInProject();
      return;
    }
    onNewChat();
  };

  const newTopicMenuItem = (project: EnrichedSession["project"] | null) => isChannelWorkspace(project?.id) ? null : (
    <DropdownMenuItem
      onSelect={() => startNewTopicInProject(project)}
      className="font-medium text-foreground/85 focus:text-foreground"
    >
      <ComposeIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{t("sidebar.newChat")}</span>
    </DropdownMenuItem>
  );

  const switcher = hasSwitchTarget && (
    <BreadcrumbMenu label={t("workspace.navigation.switchSession")} open={switcherOpen} onOpenChange={setSwitcherOpen}
      testId="topbar-session-switcher" className="w-[17rem] max-h-[min(var(--radix-dropdown-menu-content-available-height),20rem)]">
      {switcherOpen ? newTopicMenuItem(activeSession?.project ?? null) : null}
      {switcherOpen && otherTemporarySessions.length > 0 ? (
        <>
          {otherTemporarySessions.map((session) => {
            const label = deriveTemporaryChatTitle(session.preview, t("temporaryChat.title"));
            const handleCloseTemp = () => {
              if (!onCloseTemporaryChat) return;
              setSwitcherOpen(false);
              onCloseTemporaryChat(session.key);
            };
            return (
              <div key={session.key} className="flex items-center gap-1">
                <DropdownMenuItem
                  onSelect={() => onSelectSession(session.key)}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowRight") {
                      const secondary = event.currentTarget.parentElement?.querySelector<HTMLButtonElement>("[data-menu-row-action]");
                      if (secondary) {
                        event.preventDefault();
                        event.stopPropagation();
                        secondary.focus();
                      }
                    }
                  }}
                  className="min-w-0 flex-1 gap-2"
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500/75" aria-hidden />
                  <span className="truncate">{label}</span>
                </DropdownMenuItem>
                {onCloseTemporaryChat ? (
                  <button
                    type="button"
                    tabIndex={-1}
                    data-menu-row-action=""
                    aria-label={t("temporaryChat.closeAction", { title: label })}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleCloseTemp();
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "ArrowLeft") {
                        event.preventDefault();
                        event.stopPropagation();
                        event.currentTarget.parentElement?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
                      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                        const menu = event.currentTarget.closest<HTMLElement>('[role="menu"]');
                        const items = Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([data-disabled])') ?? []);
                        const current = event.currentTarget.parentElement?.querySelector<HTMLElement>('[role="menuitem"]');
                        const index = current ? items.indexOf(current) : -1;
                        if (items.length && index >= 0) {
                          event.preventDefault();
                          event.stopPropagation();
                          items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
                        }
                      } else if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        event.stopPropagation();
                        handleCloseTemp();
                      }
                    }}
                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:bg-foreground/[0.08] focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden />
                  </button>
                ) : null}
              </div>
            );
          })}
          {otherSessions.length > 0 ? <DropdownMenuSeparator /> : null}
        </>
      ) : null}

      {switcherOpen && otherSessions.map(sessionMenuItem)}
    </BreadcrumbMenu>
  );

  const projectsMenu = (
    <BreadcrumbMenu label={t("workspace.navigation.switchProject")} open={rootMenuOpen} onOpenChange={setRootMenuOpen}
      className="zen-no-scrollbar w-56">
      {rootMenuOpen && inChat && intelligence.projects
        .filter((group) => group.openSessions.length > 0 || group.project.id === activeSession?.project.id)
        .map((group) => {
          const isCurrentProject = group.project.id === activeSession?.project.id;
          return (
            <DropdownMenuSub key={group.project.id}>
              <DropdownMenuSubTrigger
                onClick={() => {
                  setRootMenuOpen(false);
                  onOpenOverview({ projectId: group.project.id });
                }}
                className={cn(
                  "gap-2 rounded-[9px] py-1.5",
                  isCurrentProject ? "font-medium text-foreground" : "text-foreground/70 focus:text-foreground",
                )}
              >
                <span className="min-w-0 flex-1 truncate">{group.project.name}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="zen-no-scrollbar w-[17rem] max-h-[min(var(--radix-dropdown-menu-content-available-height),20rem)]">
                {newTopicMenuItem(group.project)}
                {group.openSessions.slice(0, 20).map(sessionMenuItem)}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        })}
    </BreadcrumbMenu>
  );

  const currentSurfaceKey = view === "apps"
    ? (activeSettingsSection === "skills" || activeSettingsSection === "channels" ? activeSettingsSection : "apps")
    : view;
  const openSkills = onOpenSkills ?? onOpenApps;
  const openChannels = onOpenChannels ?? onOpenApps;
  const surfaces = [
    ...(onBackToChat ? [{ id: "chat", label: t("settings.backToChat"), onClick: onBackToChat }] : []),
    { id: "overview", label: homeHintLabel, onClick: () => onOpenOverview("all") },
    { id: "apps", label: t("sidebar.apps"), onClick: onOpenApps },
    { id: "skills", label: t("settings.nav.skills"), onClick: openSkills },
    { id: "channels", label: t("settings.nav.channels"), onClick: openChannels },
    { id: "automations", label: t("sidebar.automations"), onClick: onOpenAutomations },
    ...(hostPicker || view === "remote" ? [{ id: "remote", label: t("remote.title"), onClick: view === "remote" ? undefined : hostPicker?.manage }] : []),
    { id: "settings", label: t("sidebar.settings"), onClick: onOpenSettings },
  ];
  const surfacesMenuContent = rootMenuOpen && !inChat && (
    <DropdownMenuContent align="start" sideOffset={8} className="zen-no-scrollbar w-48">
      {surfaces.map((item) => {
        const isCurrent = currentSurfaceKey === item.id;
        return (
          <DropdownMenuItem
            key={item.id}
            aria-current={isCurrent ? "page" : undefined}
            onSelect={item.onClick}
            className={cn(
              "gap-2 rounded-[9px] py-1.5",
              isCurrent ? "font-medium text-foreground" : "text-foreground/70 focus:text-foreground",
            )}
          >
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {isCurrent ? <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden /> : null}
          </DropdownMenuItem>
        );
      })}
    </DropdownMenuContent>
  );

  const breadcrumbArrowClass = "host-no-drag touch-target-hit group/crumb inline-flex h-6 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground/55 transition-colors duration-150 hover:bg-foreground/[0.055] hover:text-foreground data-[state=open]:text-foreground dark:hover:bg-white/[0.09] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  const showHoverSessionDetail = Boolean(inChat && activeSession && !mobile && !isSplitChat);
  const hideSessionDetailAtRest = showHoverSessionDetail && activeDialoguesPinned;
  const canDragTitlebar = hostChromeInset || (typeof window !== "undefined" && Boolean(window.webkit?.messageHandlers?.nanobotTitlebarDrag));
  const hasChatBreadcrumb = Boolean(inChat && (activeSession || activeTemporaryTitle));
  const hasSurfaceBreadcrumb = view === "settings" || view === "apps" || view === "automations" || view === "remote";
  const showBackToChat = hasSurfaceBreadcrumb && Boolean(onBackToChat);
  useLiquidGlass(leftCapsuleRef, { rim: "along", refract: true });
  useLiquidGlass(backCapsuleRef, { rim: "along", refract: true, enabled: showBackToChat });
  useLiquidGlass(detailCapsuleRef, { rim: "along", refract: true, enabled: showHoverSessionDetail });
  useLiquidGlass(rightCapsuleRef, { rim: "along", refract: true });

  const overlayTopBar = inChat || view === "overview";

  return (
    <header
      data-testid="workspace-top-bar"
      data-workspace-topbar={mobile ? "mobile" : "desktop"}
      data-topbar-overlay={overlayTopBar ? "" : undefined}
      data-theme-surface
      onMouseDown={dragWindowFromBackground}
      className={cn(
        "group/topbar relative z-30 flex h-12 shrink-0 items-center justify-between gap-2 px-3 py-1.5 transition-colors sm:gap-3 sm:px-4",
        overlayTopBar
          ? cn("-mb-12", !canDragTitlebar && "pointer-events-none")
          : "-mb-3 bg-gradient-to-b to-transparent",
        !overlayTopBar && (view === "settings"
          ? "from-settings-canvas/85 from-15% via-settings-canvas/40 via-55%"
          : "from-background/80 from-15% via-background/35 via-55%"),
        hostChromeInset && "host-drag-region pl-[4.75rem]",
      )}
    >
      {inChat && <div
        ref={onGoalHostChange}
        data-testid="topbar-goal-slot"
        className="host-no-drag thread-header-container pointer-events-none absolute inset-x-0 top-0 z-10 hidden h-10 md:block"
      />}

      {(() => {
        const leftCapsuleExpanded = hasChatBreadcrumb || hasSurfaceBreadcrumb;
        const leftCapsuleEndPadding = !leftCapsuleExpanded
          ? "px-0"
          : mobile && inChat && (activeSession || activeTemporaryTitle)
            ? (isCompactSplitChat || (!activeSession && Boolean(activeTemporaryKey && onCloseTemporaryChat)) ? "pe-1" : "pe-3.5")
            : hasSurfaceBreadcrumb
              ? "pe-3.5"
              : inChat && activeSession
                ? (isSplitChat ? (hasSwitchTarget ? "pe-2" : "pe-1") : showHoverSessionDetail ? "pe-0" : "pe-3.5")
                : inChat && activeTemporaryTitle
                  ? ((activeTemporaryKey && onCloseTemporaryChat) || hasSwitchTarget ? "pe-2" : "pe-3.5")
                  : "pe-3.5";
        return (
      <div
        role={hasChatBreadcrumb ? "navigation" : undefined}
        aria-label={hasChatBreadcrumb ? t("workspace.navigation.breadcrumb") : undefined}
        className={cn(
          "relative z-20 flex min-w-0 items-center gap-1.5",
          hideSessionDetailAtRest ? "session-crumb-region" : !showHoverSessionDetail && "flex-1",
        )}
        data-menu-open={hideSessionDetailAtRest && (rootMenuOpen || switcherOpen || editing) ? true : undefined}
        onMouseDown={dragWindowFromBackground}
      >
        <div
          ref={leftCapsuleRef}
          data-testid="topbar-left-capsule"
          className={cn(
            "liquid-glass-capsule host-no-drag pointer-events-auto inline-flex h-9 max-w-full shrink items-center gap-0.5 rounded-full transition-colors",
            leftCapsuleExpanded
              ? cn("min-w-0 ps-0.5 md:ps-1", leftCapsuleEndPadding)
              : "w-9 shrink-0 justify-center px-0",
          )}
        >
        <HoverHint
          side="bottom"
          content={
            <span className="flex items-center gap-3">
              <span>{homeHintLabel}</span>
              <kbd className="font-sans text-muted-foreground">
                {sidebarShortcutLabel("overview", apple)}
              </kbd>
              {canJumpToTopics && <span>{t("chat.groups.all")} <kbd>↓</kbd></span>}
            </span>
          }
        >
          <button
            type="button"
            data-testid="topbar-overview-button"
            aria-label={homeHintLabel}
            aria-keyshortcuts={canJumpToTopics ? `${sidebarShortcutAria("overview")} ArrowDown` : sidebarShortcutAria("overview")}
            onKeyDown={event => {
              if (!canJumpToTopics || event.key !== "ArrowDown" || event.defaultPrevented
                || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              const first = event.currentTarget.closest("[data-workspace-shell]")
                ?.querySelector<HTMLButtonElement>("button[data-mission-session-row]:enabled");
              if (!first) return;
              event.preventDefault();
              first.focus();
            }}
            aria-current={onUnifiedHero ? "page" : undefined}
            onPointerEnter={onOverviewIntent}
            onFocus={onOverviewIntent}
            onClick={() => onOpenOverview("all")}
            className="host-no-drag inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-transform duration-150 motion-reduce:transition-none motion-safe:active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-7 md:w-7"
          >
            <img
              src="/brand/nanobot_mark.svg"
              alt=""
              className="h-[21px] w-[21px] shrink-0 select-none object-contain"
              draggable={false}
            />
          </button>
        </HoverHint>

        {mobile && inChat && (activeSession || activeTemporaryTitle) ? (
          <div className="flex min-w-0 flex-1 items-center gap-1 text-[13px] md:hidden">
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/45" />
            {editor ? editor : <button
              type="button"
              onPointerEnter={onOverviewIntent}
              onFocus={onOverviewIntent}
              onClick={() => onOpenOverview(activeScope)}
              className="host-no-drag inline-flex min-w-0 items-baseline gap-1.5 py-1 font-medium text-foreground/85 transition-colors hover:text-foreground"
            >
              <MutedHandleBadge handle={activeSession?.session.handle} />
              <BlurMorph
                contentKey={activeSession?.session.key ?? activeTemporaryKey ?? "temp"}
                className="min-w-0 truncate"
              >
                <span className="truncate">
                  {activeSession ? activeSession.title : activeTemporaryTitle}
                </span>
              </BlurMorph>
            </button>}
            {isCompactSplitChat ? (
              <DropdownMenu open={compactPaneMenuOpen} onOpenChange={setCompactPaneMenuOpen} modal={false}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    data-testid="topbar-compact-pane-switcher"
                    aria-label={t("workbench.switchPane", {
                      defaultValue: "Switch split pane ({{current}} of {{total}})",
                      current: activeGroupIndex + 1,
                      total: activeGroupPanes.length,
                    })}
                    className="host-no-drag inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-foreground/[0.06] ps-2 pe-2.5 text-[11.5px] font-medium tabular-nums text-foreground/85 transition-colors hover:bg-foreground/[0.1] dark:bg-white/[0.09]"
                  >
                    <Columns2 className="h-3 w-3 shrink-0" aria-hidden />
                    <RollingNumber
                      value={`${activeGroupIndex + 1}/${activeGroupPanes.length}`}
                      numericValue={activeGroupIndex + 1}
                    />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" sideOffset={8} className="w-60">
                  {activeGroupPanes.map((pane) => {
                    const isCurrent = pane.session.key === activeKey;
                    const handleDetachCompact = () => {
                      if (!onDetachPane) return;
                      setCompactPaneMenuOpen(false);
                      onDetachPane(pane.session.key);
                    };
                    return (
                      <div key={pane.session.key} className="flex items-center gap-1">
                        <DropdownMenuItem
                          onSelect={() => onSelectSession(pane.session.key)}
                          onKeyDown={(event) => {
                            if (event.key === "ArrowRight") {
                              const secondary = event.currentTarget.parentElement?.querySelector<HTMLButtonElement>("[data-menu-row-action]");
                              if (secondary) {
                                event.preventDefault();
                                event.stopPropagation();
                                secondary.focus();
                              }
                            }
                          }}
                          className={cn("min-w-0 flex-1 gap-2", isCurrent && "font-medium text-foreground")}
                        >
                          <MenuSessionHandle handle={pane.session.handle} />
                          <span className="min-w-0 flex-1 truncate">{pane.title}</span>
                          {isCurrent ? <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden /> : null}
                        </DropdownMenuItem>
                        {onDetachPane ? (
                          <button
                            type="button"
                            tabIndex={-1}
                            data-menu-row-action=""
                            aria-label={t("workbench.detachPaneNamed", { defaultValue: "Remove {{title}} from split", title: pane.title })}
                            onClick={(event) => {
                              event.stopPropagation();
                              handleDetachCompact();
                            }}
                            onKeyDown={(event) => {
                              if (event.key === "ArrowLeft") {
                                event.preventDefault();
                                event.stopPropagation();
                                event.currentTarget.parentElement?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
                              } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                                const menu = event.currentTarget.closest<HTMLElement>('[role="menu"]');
                                const items = Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([data-disabled])') ?? []);
                                const current = event.currentTarget.parentElement?.querySelector<HTMLElement>('[role="menuitem"]');
                                const index = current ? items.indexOf(current) : -1;
                                if (items.length && index >= 0) {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
                                }
                              } else if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                event.stopPropagation();
                                handleDetachCompact();
                              }
                            }}
                            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:bg-foreground/[0.08] focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <X className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        ) : null}
                      </div>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            {!activeSession && activeTemporaryKey && onCloseTemporaryChat ? (
              <button
                type="button"
                data-testid="topbar-mobile-close-temporary"
                aria-label={t("temporaryChat.closeAction", { title: activeTemporaryTitle ?? t("temporaryChat.title") })}
                onClick={() => onCloseTemporaryChat(activeTemporaryKey)}
                className="host-no-drag inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            ) : null}
          </div>
        ) : null}

        {hasSurfaceBreadcrumb ? (
          <nav
            aria-label={t("workspace.navigation.breadcrumb")}
            className="flex min-w-0 items-center gap-0.5 text-[13px] leading-[1.25]"
          >
            <DropdownMenu modal={false} open={rootMenuOpen} onOpenChange={setRootMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t("workspace.navigation.switchView")}
                  className={breadcrumbArrowClass}
                >
                  <BreadcrumbMenuChevron />
                </button>
              </DropdownMenuTrigger>
              {surfacesMenuContent}
            </DropdownMenu>
            <BlurMorph
              contentKey={currentSurfaceKey}
              className="min-w-0 truncate ps-0.5 font-medium text-foreground/90"
            >
              <span className="truncate">
                {surfaces.find(item => item.id === currentSurfaceKey)?.label}
              </span>
            </BlurMorph>
          </nav>
        ) : null}

        {inChat && (activeSession || activeTemporaryTitle) ? (
          <div
            className={cn("hidden min-w-0 flex-1 items-center gap-0.5 text-[13px] leading-normal md:flex", !editing && "overflow-hidden")}
          >
            {activeSession ? (
              <>
                <button
                  type="button"
                  onPointerEnter={onOverviewIntent}
                  onFocus={onOverviewIntent}
                  onClick={() => onOpenOverview(activeScope)}
                  className="host-no-drag inline-flex h-7 max-w-[8rem] shrink-0 items-center truncate rounded-sm px-0.5 text-muted-foreground/80 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:max-w-[11rem]"
                >
                  <span className="truncate">{activeSession.project.name}</span>
                </button>
                {projectsMenu}

                {isSplitChat && !mobile && editor ? editor : isSplitChat ? (
                  <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden pl-0.5">
                    {visiblePanes.map(sessionTitle)}
                  </div>
                ) : !showHoverSessionDetail ? (
                  <div className="flex min-w-0 flex-1 items-center gap-2 pl-0.5">
                    <MutedHandleBadge handle={activeSession.session.handle} />
                    <BlurMorph
                      contentKey={activeSession.session.key}
                      className="min-w-0 truncate font-medium text-foreground/90"
                    >
                      <span className="truncate">{activeSession.title}</span>
                    </BlurMorph>
                  </div>
                ) : null}
                {isSplitChat && switcher}
              </>
            ) : (
              <>
                <span className="min-w-0 truncate pl-0.5 font-medium text-foreground/90">
                  {activeTemporaryTitle}
                </span>
                {switcher}
                {activeTemporaryKey && onCloseTemporaryChat && <button type="button" className={breadcrumbArrowClass}
                  aria-label={t("temporaryChat.closeAction", { title: activeTemporaryTitle })}
                  onClick={() => onCloseTemporaryChat(activeTemporaryKey)}><X className="h-3.5 w-3.5" /></button>}
              </>
            )}
          </div>
        ) : null}
        </div>

        {motionAllowed ? (
          <AnimatePresence initial={false}>
            {showBackToChat && onBackToChat ? (
              <m.button
                key="topbar-back-to-chat"
                ref={backCapsuleRef}
                type="button"
                data-testid="topbar-back-to-chat"
                onClick={onBackToChat}
                aria-label={t("settings.backToChat")}
                initial={{ opacity: 0, scale: 0.92, x: -4 }}
                animate={{ opacity: 1, scale: 1, x: 0 }}
                exit={{ opacity: 0, scale: 0.92, x: -4 }}
                transition={{ duration: 0.16, ease: MOTION_EASE }}
                className="group liquid-glass-capsule host-no-drag pointer-events-auto inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full text-[13px] font-medium leading-[1.25] text-foreground/85 transition-[color,transform] duration-150 hover:text-foreground motion-safe:active:scale-[0.97] motion-reduce:transition-none max-sm:w-9 max-sm:px-0 sm:ps-2.5 sm:pe-3.5"
              >
                <ArrowLeft className="h-3.5 w-3.5 shrink-0 transition-transform duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-safe:group-hover:-translate-x-0.5 motion-reduce:transition-none rtl:rotate-180 motion-safe:rtl:group-hover:translate-x-0.5" aria-hidden />
                <span className="hidden sm:inline">{t("settings.backToChat")}</span>
              </m.button>
            ) : null}
          </AnimatePresence>
        ) : showBackToChat && onBackToChat ? (
          <button
            ref={backCapsuleRef}
            type="button"
            data-testid="topbar-back-to-chat"
            onClick={onBackToChat}
            aria-label={t("settings.backToChat")}
            className="group liquid-glass-capsule host-no-drag pointer-events-auto inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full text-[13px] font-medium leading-[1.25] text-foreground/85 transition-[color,transform] duration-150 hover:text-foreground motion-safe:active:scale-[0.97] motion-reduce:transition-none max-sm:w-9 max-sm:px-0 sm:ps-2.5 sm:pe-3.5"
          >
            <ArrowLeft className="h-3.5 w-3.5 shrink-0 transition-transform duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-safe:group-hover:-translate-x-0.5 motion-reduce:transition-none rtl:rotate-180 motion-safe:rtl:group-hover:translate-x-0.5" aria-hidden />
            <span className="hidden sm:inline">{t("settings.backToChat")}</span>
          </button>
        ) : null}

        {showHoverSessionDetail && activeSession ? (
          <div
            ref={detailCapsuleRef}
            data-edit-title={editing ? activeSession.title : undefined}
            className={cn(
              "session-crumb-detail liquid-glass-capsule host-no-drag pointer-events-auto hidden h-9 min-w-0 items-center gap-2 rounded-full ps-2.5 text-[13px] leading-normal md:inline-flex",
              !editing && hasSwitchTarget ? "pe-2" : "pe-3.5",
              editing ? "min-w-[14rem] max-w-[min(24rem,calc(50vw-9rem))]" : "max-w-[min(19rem,max(10rem,calc(50vw-11rem)))]",
            )}
          >
            <MutedHandleBadge handle={activeSession.session.handle} />
            {editor || <span className="inline-flex min-w-0 items-center gap-0.5">
              {sessionTitle(activeSession)}
              {parentProvenance ? (
                <HoverHint content={t("thread.subagents.fromParent", { parent: parentProvenance.label })} side="bottom">
                  <button
                    type="button"
                    data-testid="topbar-subagent-parent"
                    disabled={!parentProvenance.navigable}
                    aria-label={t("thread.subagents.fromParent", { parent: parentProvenance.label })}
                    onClick={parentProvenance.navigable ? () => onSelectSession(parentProvenance.key) : undefined}
                    className={cn(
                      "ms-1 inline-flex h-6 max-w-[7.5rem] shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium text-muted-foreground",
                      parentProvenance.navigable
                        ? "host-no-drag bg-foreground/[0.045] transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-white/[0.06] dark:hover:bg-white/[0.11]"
                        : "cursor-default bg-foreground/[0.035] text-muted-foreground/75 dark:bg-white/[0.04]",
                    )}
                  >
                    <CornerDownRight className="h-3 w-3 shrink-0" aria-hidden />
                    <span className="truncate">{parentProvenance.label}</span>
                  </button>
                </HoverHint>
              ) : null}
              {switcher}
            </span>}
          </div>
        ) : null}
      </div>
        );
      })()}

      <div className="pointer-events-auto flex h-9 shrink-0 items-center gap-2">
        <ActiveDialoguesPanel items={activeDialogues} mobile={mobile}
          allowAutoPin={inChat && !isSplitChat}
          activeKey={inChat ? (activeKey ?? activeTemporaryKey ?? null) : null}
          visibleKeys={inChat ? visibleSessionKeys : undefined}
          onSelectSession={onSelectSession}
          onTogglePinTopic={onTogglePinActiveDialogue}
          onPinnedChange={setActiveDialoguesPinned}
          onOpenOverview={view === "overview" ? undefined : () => onOpenOverview("all")} />

        <div
          ref={rightCapsuleRef}
          data-testid="topbar-right-capsule"
          className="liquid-glass-capsule host-no-drag flex h-9 shrink-0 items-center gap-0.5 rounded-full px-1 max-md:min-w-9 max-md:justify-center max-md:px-0.5"
        >
        <div className="flex h-7 shrink-0 items-center gap-0.5 [&:not(:has(button))]:hidden">
          {overlayTopBar && <div
            ref={setThreadActionsHost}
            data-testid="topbar-thread-actions"
            className="host-no-drag flex h-7 shrink-0 items-center gap-0.5 empty:hidden [&_button]:inline-flex [&_button]:h-7 [&_button]:w-7 [&_button]:items-center [&_button]:justify-center [&_button]:rounded-full [&_button]:p-0 [&_button]:text-muted-foreground/80 [&_button:hover]:bg-foreground/[0.06] [&_button:hover]:text-foreground dark:[&_button:hover]:bg-white/[0.09] [&_svg]:h-4 [&_svg]:w-4 max-md:[&_[data-prompt-navigator-trigger]]:hidden max-md:[&_[data-session-info-trigger]]:hidden"
          />}

          {motionAllowed ? (
            <AnimatePresence initial={false}>
              {archiveActive ? (
                <m.span
                  key="topbar-done-action"
                  initial={{ opacity: 0, scale: 0.86 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.86 }}
                  transition={{ duration: 0.14, ease: MOTION_EASE }}
                  className="hidden md:inline-flex"
                >
                  <HoverHint content={archiveLabel} side="bottom">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      data-testid="topbar-done-button"
                      aria-label={archiveLabel}
                      onClick={archiveActive}
                      className="host-no-drag inline-flex h-7 w-7 rounded-full p-0 text-muted-foreground/80 transition-colors hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.09]"
                    >
                      <ArchiveActionIcon className="h-4 w-4" aria-hidden />
                    </Button>
                  </HoverHint>
                </m.span>
              ) : null}
            </AnimatePresence>
          ) : archiveActive ? (
            <HoverHint content={archiveLabel} side="bottom">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="topbar-done-button"
                aria-label={archiveLabel}
                onClick={archiveActive}
                className="host-no-drag hidden h-7 w-7 rounded-full p-0 text-muted-foreground/80 transition-colors hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.09] md:inline-flex"
              >
                <ArchiveActionIcon className="h-4 w-4" aria-hidden />
              </Button>
            </HoverHint>
          ) : null}

          <span aria-hidden className="mx-1 hidden h-3.5 w-px shrink-0 bg-border/80 sm:inline-block" />
        </div>

        <div
          className={cn(
            "flex h-7 items-center gap-0.5 transition-opacity duration-200",
            inChat && "media-hover:opacity-75 hover:opacity-100 focus-within:opacity-100 group-hover/topbar:opacity-100",
          )}
        >
          {motionAllowed ? (
            <AnimatePresence initial={false}>
              {showNewChatButton ? (
                <m.span
                  key="topbar-new-chat-action"
                  initial={{ opacity: 0, scale: 0.86 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.86 }}
                  transition={{ duration: 0.14, ease: MOTION_EASE }}
                  className={cn("inline-flex", inChat && "hidden md:inline-flex")}
                >
                  <HoverHint
                    side="bottom"
                    content={
                      <span className="flex items-center gap-3">
                        <span>{t("sidebar.newChat")}</span>
                        <kbd className="font-sans text-muted-foreground">
                          {sidebarShortcutLabel("newChat", apple)}
                        </kbd>
                      </span>
                    }
                  >
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      data-testid="topbar-new-chat-button"
                      aria-label={t("sidebar.newChat")}
                      aria-keyshortcuts={sidebarShortcutAria("newChat")}
                      onPointerEnter={onOverviewIntent}
                      onFocus={onOverviewIntent}
                      onClick={onNewChat}
                      className="host-no-drag h-8 w-8 rounded-full p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.09] md:h-7 md:w-7"
                    >
                      <ComposeIcon className="h-4 w-4" />
                    </Button>
                  </HoverHint>
                </m.span>
              ) : null}
            </AnimatePresence>
          ) : showNewChatButton && <HoverHint
            side="bottom"
            content={
              <span className="flex items-center gap-3">
                <span>{t("sidebar.newChat")}</span>
                <kbd className="font-sans text-muted-foreground">
                  {sidebarShortcutLabel("newChat", apple)}
                </kbd>
              </span>
            }
          >
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="topbar-new-chat-button"
              aria-label={t("sidebar.newChat")}
              aria-keyshortcuts={sidebarShortcutAria("newChat")}
              onPointerEnter={onOverviewIntent}
              onFocus={onOverviewIntent}
              onClick={onNewChat}
              className={cn(
                "host-no-drag h-8 w-8 rounded-full p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.09] md:h-7 md:w-7",
                inChat && "hidden md:inline-flex",
              )}
            >
              <ComposeIcon className="h-4 w-4" />
            </Button>
          </HoverHint>}

          <HoverHint
            side="bottom"
            content={
              <span className="flex items-center gap-3">
                <span>{t("sidebar.searchAria")}</span>
                <kbd className="font-sans text-muted-foreground">
                  {sidebarShortcutLabel("search", apple)}
                </kbd>
              </span>
            }
          >
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="topbar-search-button"
              aria-label={t("sidebar.searchAria")}
              aria-keyshortcuts={sidebarShortcutAria("search")}
              onClick={onOpenSearch}
              className="host-no-drag hidden h-7 w-7 rounded-full p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.09] md:inline-flex"
            >
              <SearchIcon className="h-4 w-4" />
            </Button>
          </HoverHint>

          {availableUpdate && onOpenUpdates ? (
            <UpdateNotice {...availableUpdate} onOpen={onOpenUpdates} collapsed placement="topbar" />
          ) : null}

          <LazyHostSwitcher
            collapsed
            menuSide="bottom"
            className="!min-h-0 !min-w-0 hidden h-7 w-7 rounded-full p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.09] md:inline-flex [&_span[aria-hidden]]:ring-background [&_svg]:h-4 [&_svg]:w-4"
          />

          <DropdownMenu open={globalMenuOpen} onOpenChange={(next) => {
            if (next) {
              setHasPromptNavigator(Boolean(threadActionsHostRef.current?.querySelector("[data-prompt-navigator-available]")));
              setHasSessionInfo(Boolean(threadActionsHostRef.current?.querySelector("[data-session-info-trigger]")));
              onSettingsIntent?.();
            }
            setGlobalMenuOpen(next);
          }}>
            <HoverHint content={t("common.more")} side="bottom" enabled={!globalMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  ref={globalMenuButton}
                  data-testid="topbar-global-menu"
                  aria-label={t("common.more")}
                  onPointerEnter={onSettingsIntent}
                  onFocus={onSettingsIntent}
                  className={cn(
                    "icon-action host-no-drag relative inline-flex h-8 w-8 items-center justify-center rounded-full transition-colors hover:bg-foreground/[0.06] hover:text-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground dark:hover:bg-white/[0.09] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 md:h-7 md:w-7",
                    hasSurfaceBreadcrumb ? "text-foreground" : "text-muted-foreground",
                  )}
                >
                  <MoreHorizontal className="h-4 w-4" aria-hidden />
                  {hasSurfaceBreadcrumb ? (
                    <span
                      aria-hidden
                      className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-foreground/75"
                    />
                  ) : null}
                </button>
              </DropdownMenuTrigger>
            </HoverHint>
            <GlobalMenuContent mobile={mobile} onCloseAutoFocus={event => {
              if (pendingMenuRename.current) {
                event.preventDefault();
                setEditingKey(pendingMenuRename.current);
                pendingMenuRename.current = null;
              }
            }}>
              {mobile && inChat ? (
                <>
                  {showNewChatButton && <DropdownMenuItem onSelect={onNewChat}>
                    <ComposeIcon className="h-3.5 w-3.5" />
                    {t("sidebar.newChat")}
                  </DropdownMenuItem>}
                  {hasPromptNavigator ? (
                    <DropdownMenuItem onSelect={() => requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("nanobot:open-prompt-navigator")))}>
                      <PromptNavigationIcon className="h-3.5 w-3.5" />
                      {t("thread.promptNavigator.open")}
                    </DropdownMenuItem>
                  ) : null}
                  {hasSessionInfo ? (
                    <DropdownMenuItem onSelect={() => requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("nanobot:open-session-info")))}>
                      <CalendarClock className="h-3.5 w-3.5" />
                      {t("thread.header.sessionInfo")}
                    </DropdownMenuItem>
                  ) : null}
                  {renameKey ? (
                    <DropdownMenuItem onSelect={() => { pendingMenuRename.current = renameKey; }}>
                      <Pencil className="h-3.5 w-3.5" />
                      {t("chat.rename")}
                    </DropdownMenuItem>
                  ) : null}
                  {!activeSession && activeTemporaryKey && onCloseTemporaryChat ? (
                    <DropdownMenuItem onSelect={() => onCloseTemporaryChat(activeTemporaryKey)}>
                      <X className="h-3.5 w-3.5" />
                      {t("temporaryChat.closeAction", { title: activeTemporaryTitle ?? t("temporaryChat.title") })}
                    </DropdownMenuItem>
                  ) : null}
                  {archiveActive ? (
                    <DropdownMenuItem onSelect={archiveActive}>
                      <ArchiveActionIcon className="h-3.5 w-3.5" aria-hidden />
                      {archiveLabel}
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuSeparator />
                </>
              ) : null}
              {!mobile && inChat && archiveActive ? (
                <>
                  <DropdownMenuItem onSelect={archiveActive}>
                    <ArchiveActionIcon className="h-3.5 w-3.5" aria-hidden />
                    {archiveLabel}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              ) : null}
              {mobile ? (
                <>
                  <DropdownMenuItem onSelect={onOpenSearch}>
                    <SearchIcon className="h-3.5 w-3.5" />
                    {t("sidebar.searchAria")}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              ) : null}

              <DropdownMenuItem
                aria-current={currentSurfaceKey === "channels" ? "page" : undefined}
                onSelect={openChannels}
                className={cn(currentSurfaceKey === "channels" && "font-medium text-foreground")}
              >
                <MessageCircleMore className="h-3.5 w-3.5" />
                <span className="min-w-0 flex-1 truncate">{t("settings.nav.channels")}</span>
                {currentSurfaceKey === "channels" ? <Check className="h-3.5 w-3.5 shrink-0" aria-hidden /> : null}
              </DropdownMenuItem>
              <DropdownMenuItem
                aria-current={currentSurfaceKey === "apps" ? "page" : undefined}
                aria-keyshortcuts={mobile ? undefined : sidebarShortcutAria("apps")}
                onSelect={onOpenApps}
                className={cn(currentSurfaceKey === "apps" && "font-medium text-foreground")}
              >
                <AppsIcon className="h-3.5 w-3.5" />
                <span className="min-w-0 flex-1 truncate">{t("sidebar.apps")}</span>
                {currentSurfaceKey === "apps" ? (
                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />
                ) : !mobile ? (
                  <kbd className="ml-auto font-sans text-[11px] text-muted-foreground/75">
                    {sidebarShortcutLabel("apps", apple)}
                  </kbd>
                ) : null}
              </DropdownMenuItem>
              <DropdownMenuItem
                aria-current={currentSurfaceKey === "skills" ? "page" : undefined}
                onSelect={openSkills}
                className={cn(currentSurfaceKey === "skills" && "font-medium text-foreground")}
              >
                <SkillsIcon className="h-3.5 w-3.5" />
                <span className="min-w-0 flex-1 truncate">{t("settings.nav.skills")}</span>
                {currentSurfaceKey === "skills" ? <Check className="h-3.5 w-3.5 shrink-0" aria-hidden /> : null}
              </DropdownMenuItem>
              <DropdownMenuItem
                aria-current={currentSurfaceKey === "automations" ? "page" : undefined}
                aria-keyshortcuts={mobile ? undefined : sidebarShortcutAria("automations")}
                onSelect={onOpenAutomations}
                className={cn(currentSurfaceKey === "automations" && "font-medium text-foreground")}
              >
                <AutomationsIcon className="h-3.5 w-3.5" />
                <span className="min-w-0 flex-1 truncate">{t("sidebar.automations")}</span>
                {currentSurfaceKey === "automations" ? (
                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />
                ) : !mobile ? (
                  <kbd className="ml-auto font-sans text-[11px] text-muted-foreground/75">
                    {sidebarShortcutLabel("automations", apple)}
                  </kbd>
                ) : null}
              </DropdownMenuItem>

              <DropdownMenuSeparator />

              <DropdownMenuItem
                aria-current={currentSurfaceKey === "settings" ? "page" : undefined}
                aria-keyshortcuts={mobile ? undefined : sidebarShortcutAria("settings")}
                onSelect={onOpenSettings}
                className={cn(currentSurfaceKey === "settings" && "font-medium text-foreground")}
              >
                <SettingsIcon className="h-3.5 w-3.5" />
                <span className="min-w-0 flex-1 truncate">{t("sidebar.settings")}</span>
                {currentSurfaceKey === "settings" ? (
                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />
                ) : !mobile ? (
                  <kbd className="ml-auto font-sans text-[11px] text-muted-foreground/75">
                    {sidebarShortcutLabel("settings", apple)}
                  </kbd>
                ) : null}
              </DropdownMenuItem>
              <LazyHostSwitcherMenuItem onOpenSheet={() => setHostSheetOpen(true)} />

              <DropdownMenuSeparator />

              <DropdownMenuItem onSelect={onToggleTheme}>
                <ThemeToggleIcon theme={theme} className="h-3.5 w-3.5" />
                <span className="min-w-0 flex-1 truncate">{themeToggleLabel}</span>
              </DropdownMenuItem>
            </GlobalMenuContent>
          </DropdownMenu>
          <LazyHostSwitcherSheet open={hostSheetOpen} onOpenChange={setHostSheetOpen} />
        </div>
        </div>
      </div>
    </header>
  );
}

function GlobalMenuContent({ mobile, children, onCloseAutoFocus }: {
  mobile: boolean;
  children: ReactNode;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const { t } = useTranslation();
  const [showLanguages, setShowLanguages] = useState(false);
  const languageToggle = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    languageToggle.current?.scrollIntoView({ block: "nearest" });
  }, [showLanguages]);

  const locale = currentLocale();
  const languageLabel = (
    <>
      <Globe2 aria-hidden />
      <span className="min-w-0 flex-1 truncate">{t("settings.rows.language")}</span>
      <span className="shrink-0 text-[11px] text-muted-foreground/80">
        {supportedLocales.find(option => option.code === locale)?.nativeLabel}
      </span>
    </>
  );
  const languages = supportedLocales.map(({ code, nativeLabel }) => {
    const selected = code === locale;
    return (
      <DropdownMenuItem
        key={code}
        onSelect={() => {
          if (selected) persistLocale(code);
          else void setAppLanguage(code);
        }}
        className={cn(selected && "font-medium text-foreground")}
      >
        <span className="min-w-0 flex-1 truncate">{nativeLabel}</span>
        {selected && <Check aria-hidden />}
      </DropdownMenuItem>
    );
  });

  return (
    <DropdownMenuContent align="end" sideOffset={8} className="w-56" onCloseAutoFocus={event => {
      setShowLanguages(false);
      onCloseAutoFocus(event);
    }}>
      {mobile ? (
        <>
          {!showLanguages && children}
          <DropdownMenuItem ref={languageToggle} onSelect={event => {
            event.preventDefault();
            setShowLanguages(!showLanguages);
          }}>
            {showLanguages ? (
              <><ArrowLeft aria-hidden />{t("common.back")}</>
            ) : (
              <>{languageLabel}<ChevronRight className="text-muted-foreground/50" aria-hidden /></>
            )}
          </DropdownMenuItem>
          {showLanguages && <><DropdownMenuSeparator />{languages}</>}
        </>
      ) : (
        <>
          {children}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>{languageLabel}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-[min(var(--radix-dropdown-menu-content-available-height),20rem)] w-44">
              {languages}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </>
      )}
    </DropdownMenuContent>
  );
}
