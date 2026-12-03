import { type MouseEvent, type ReactNode, useContext, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  AppsIcon,
  ArchiveIcon,
  ArchiveRestore,
  AutomationsIcon,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  ComposeIcon,
  MoreHorizontal,
  Pencil,
  PromptNavigationIcon,
  SearchIcon,
  SettingsIcon,
  X,
} from "@/icons";
import { ThemeToggleIcon } from "@/components/icons/ThemeToggleIcon";
import { SidebarTopicRename } from "@/components/SidebarTopicRename";
import { UpdateNotice } from "@/components/UpdateNotice";
import { HostNavigationContext } from "@/components/remote/host-navigation";
import { HostSwitcher, HostSwitcherMenuItem, HostSwitcherSheet } from "@/components/remote/HostSwitcher";
import { MutedHandleBadge, SessionStatusDot } from "@/components/session/SessionVisuals";
import { ActiveDialoguesPanel } from "@/components/session/ActiveDialoguesPanel";
import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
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
import { HoverHint } from "@/components/ui/hover-hint";
import {
  type EnrichedSession,
  type SessionIntelligenceSnapshot,
} from "@/lib/session-intelligence";
import { deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import { sidebarShortcutAria, sidebarShortcutLabel } from "@/lib/sidebar-shortcuts";
import type { UpdateMethod } from "@/lib/api";
import type { ChatSummary } from "@/lib/types";
import type { ShellView } from "@/shell-route";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform = navigator.platform || "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

function BreadcrumbChevron({ className }: { className?: string }) {
  return <ChevronRight className={className} />;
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
        className="host-no-drag inline-flex h-6 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground/70 hover:bg-foreground/[0.055] hover:text-foreground data-[state=open]:text-foreground">
        <ChevronDown className="h-3.5 w-3.5" aria-hidden />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" alignOffset={offset} sideOffset={8} className={className}
      data-testid={testId && `${testId}-popover`}>{children}</DropdownMenuContent>
  </DropdownMenu>;
}

// Only the bare layout surface can move the Mac window. Children (including
// controls added later or rendered through a portal) keep ordinary web input.
function dragWindowFromBackground(event: MouseEvent<HTMLElement>) {
  if (event.button !== 0 || !event.nativeEvent.isTrusted || event.target !== event.currentTarget) return;
  const drag = window.webkit?.messageHandlers?.nanobotTitlebarDrag;
  if (!drag) return;
  event.preventDefault();
  drag.postMessage(null);
}

export interface WorkspaceTopBarProps {
  view: ShellView;
  intelligence: SessionIntelligenceSnapshot;
  activeDialogues: readonly ActiveDialogue[];
  mobile: boolean;
  temporarySessions?: ChatSummary[];
  activeSession: EnrichedSession | null;
  activeTemporaryTitle: string | null;
  activeTemporaryKey?: string | null;
  visibleSessionKeys: ReadonlySet<string>;
  theme: "light" | "dark";
  hostChromeInset?: boolean;
  availableUpdate?: {
    version: string;
    onDismiss: () => void;
    onRequestUpdate?: () => void;
    installationMethod?: UpdateMethod | null;
  };
  onOpenOverview: (projectId?: string | null) => void;
  onSelectSession: (key: string) => void;
  onCloseTemporaryChat?: (key: string) => void;
  onRequestRename: (key: string, title: string) => Promise<void>;
  onNewChat: () => void;
  onArchiveSession: (key: string, archive: boolean) => void;
  onDismissNewChat?: () => void;
  onOpenSearch: () => void;
  onOpenApps: () => void;
  onOpenAutomations: () => void;
  onOpenSettings: () => void;
  onOpenUpdates?: () => void;
  onSettingsIntent?: () => void;
  onToggleTheme: () => void;
  onThreadActionsHostChange?: (element: HTMLDivElement | null) => void;
  onGoalHostChange?: (element: HTMLDivElement | null) => void;
}

export function WorkspaceTopBar({
  view,
  intelligence,
  activeDialogues,
  mobile,
  temporarySessions = [],
  activeSession,
  activeTemporaryTitle,
  activeTemporaryKey,
  visibleSessionKeys,
  theme,
  hostChromeInset = false,
  availableUpdate,
  onOpenOverview,
  onSelectSession,
  onCloseTemporaryChat,
  onRequestRename,
  onNewChat,
  onArchiveSession,
  onDismissNewChat,
  onOpenSearch,
  onOpenApps,
  onOpenAutomations,
  onOpenSettings,
  onOpenUpdates,
  onSettingsIntent,
  onToggleTheme,
  onThreadActionsHostChange,
  onGoalHostChange,
}: WorkspaceTopBarProps) {
  const { t } = useTranslation();
  const hostPicker = useContext(HostNavigationContext);
  const apple = isApplePlatform();
  const [rootMenuOpen, setRootMenuOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [hostSheetOpen, setHostSheetOpen] = useState(false);
  const [hasPromptNavigator, setHasPromptNavigator] = useState(false);
  const [hasSessionInfo, setHasSessionInfo] = useState(false);
  const leftCapsuleRef = useRef<HTMLDivElement>(null);
  const detailCapsuleRef = useRef<HTMLDivElement>(null);
  const rightCapsuleRef = useRef<HTMLDivElement>(null);
  const threadActionsHostRef = useRef<HTMLDivElement | null>(null);
  const setThreadActionsHost = (element: HTMLDivElement | null) => {
    threadActionsHostRef.current = element;
    onThreadActionsHostChange?.(element);
  };

  const inChat = view === "chat";
  const visiblePanes = Array.from(visibleSessionKeys).flatMap(key => intelligence.byKey.get(key) ?? []);
  const isSplitChat = inChat && visiblePanes.length > 1;
  const activeKey = activeSession?.session.key ?? null;
  const renameKey = activeSession?.session.kind === "channel" ? null : activeKey;

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const pendingMenuRename = useRef<string | null>(null);
  const mobileMenuButton = useRef<HTMLButtonElement>(null);
  if (editingKey && (!inChat || editingKey !== renameKey)) setEditingKey(null);
  const editing = editingKey !== null && editingKey === renameKey;
  const editor = editing && activeSession && (
    <div className="host-no-drag relative min-w-0 max-w-md flex-1 leading-normal [&_[role=alert]]:absolute [&_[role=alert]]:rounded-md [&_[role=alert]]:bg-background">
      <SidebarTopicRename key={editingKey} title={activeSession.title}
        onSave={title => onRequestRename(editingKey, title)}
        onClose={reason => {
          setEditingKey(current => current === editingKey ? null : current);
          if (mobile || reason === "cancel") {
            requestAnimationFrame(() => (mobile ? mobileMenuButton : renameButton).current?.focus());
          }
        }} />
    </div>
  );
  const renameAction = renameKey ? <HoverHint content={t("chat.rename")} side="bottom">
    <button ref={renameButton} type="button" aria-label={t("chat.rename")}
      onClick={() => setEditingKey(renameKey)}
      className="icon-action host-no-drag relative inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity group-hover/title:opacity-100 focus-visible:opacity-100 hover:text-foreground">
      <Pencil className="h-3 w-3" aria-hidden />
    </button>
  </HoverHint> : null;

  const archiveActive = inChat && activeSession && (activeSession.archived
    || (activeSession.attention !== "running" && activeSession.attention !== "recovery"))
    ? () => onArchiveSession(activeSession.session.key, !activeSession.archived) : onDismissNewChat;
  const archiveLabel = t(activeSession?.archived ? "chat.unarchive" : "workspace.navigation.archiveSession");
  const ArchiveActionIcon = activeSession?.archived ? ArchiveRestore : ArchiveIcon;

  const homeHintLabel = t("workspace.navigation.home");
  const themeToggleLabel = theme === "dark"
    ? t("workspace.navigation.lightMode")
    : t("workspace.navigation.darkMode");

  const currentProjectSessions = useMemo(() => {
    if (!activeSession) return intelligence.open;
    const match = intelligence.projects.find((group) => group.project.id === activeSession.project.id);
    return match ? match.openSessions : intelligence.open;
  }, [activeSession, intelligence.open, intelligence.projects]);

  const otherSessions = currentProjectSessions.filter(item => item.session.key !== activeKey).slice(0, 20);
  const otherTemporarySessions = temporarySessions.filter(item => item.key !== activeTemporaryKey);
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
        <MutedHandleBadge handle={item.session.handle} />
        <span className="min-w-0 flex-1 truncate">{item.title}</span>
        {item.attention !== "idle" ? <SessionStatusDot state={item.attention} size="sm" /> : null}
        {isCurrent ? <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden /> : null}
      </DropdownMenuItem>
    );
  };

  const switcher = hasSwitchTarget && (
    <BreadcrumbMenu label={t("workspace.navigation.switchSession")} open={switcherOpen} onOpenChange={setSwitcherOpen}
      testId="topbar-session-switcher" className="w-[17rem] max-h-[min(var(--radix-dropdown-menu-content-available-height),20rem)]">
      {switcherOpen && otherTemporarySessions.length > 0 ? (
        <>
          {otherTemporarySessions.map((session) => {
            const label = deriveTemporaryChatTitle(session.preview, t("temporaryChat.title"));
            return (
              <div key={session.key} className="flex items-center gap-1">
                <DropdownMenuItem onSelect={() => onSelectSession(session.key)} className="min-w-0 flex-1 gap-2">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500/75" aria-hidden />
                  <span className="truncate">{label}</span>
                </DropdownMenuItem>
                {onCloseTemporaryChat ? (
                  <DropdownMenuItem
                    aria-label={t("temporaryChat.closeAction", { title: label })}
                    onSelect={() => onCloseTemporaryChat(session.key)}
                    className="shrink-0 text-muted-foreground"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden />
                  </DropdownMenuItem>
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
          if (group.openSessions.length === 0) {
            return (
              <DropdownMenuItem
                key={group.project.id}
                onSelect={() => onOpenOverview(group.project.id)}
                className={cn(
                  "gap-2 rounded-[9px] py-1.5",
                  isCurrentProject ? "font-medium text-foreground" : "text-foreground/70 focus:text-foreground",
                )}
              >
                <span className="min-w-0 flex-1 truncate">{group.project.name}</span>
                {isCurrentProject ? <Check className="h-3.5 w-3.5 shrink-0 text-foreground/80" aria-hidden /> : null}
              </DropdownMenuItem>
            );
          }
          return (
            <DropdownMenuSub key={group.project.id}>
              <DropdownMenuSubTrigger
                onClick={() => {
                  setRootMenuOpen(false);
                  onOpenOverview(group.project.id);
                }}
                className={cn(
                  "gap-2 rounded-[9px] py-1.5",
                  isCurrentProject ? "font-medium text-foreground" : "text-foreground/70 focus:text-foreground",
                )}
              >
                <span className="min-w-0 flex-1 truncate">{group.project.name}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="zen-no-scrollbar w-[17rem] max-h-[min(var(--radix-dropdown-menu-content-available-height),20rem)]">
                {group.openSessions.slice(0, 20).map(sessionMenuItem)}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        })}
    </BreadcrumbMenu>
  );

  const surfaces = [
    { id: "overview", label: homeHintLabel, onClick: () => onOpenOverview(null) },
    { id: "apps", label: t("sidebar.apps"), onClick: onOpenApps },
    { id: "automations", label: t("sidebar.automations"), onClick: onOpenAutomations },
    ...(hostPicker || view === "remote" ? [{ id: "remote", label: t("remote.title"), onClick: view === "remote" ? undefined : hostPicker?.manage }] : []),
    { id: "settings", label: t("sidebar.settings"), onClick: onOpenSettings },
  ];
  const surfacesMenuContent = rootMenuOpen && !inChat && (
    <DropdownMenuContent align="start" sideOffset={8} className="zen-no-scrollbar w-44">
      {surfaces.map((item) => {
        const isCurrent = view === item.id;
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

  const breadcrumbArrowClass = "host-no-drag group/crumb inline-flex h-6 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground/55 transition-colors duration-150 hover:bg-foreground/[0.055] hover:text-foreground data-[state=open]:text-foreground dark:hover:bg-white/[0.09] focus-visible:outline-none";
  const breadcrumbArrowWrapClass = "inline-flex h-3.5 w-3.5 origin-center items-center justify-center transition-transform duration-150 ease-out group-data-[state=open]/crumb:rotate-90";
  const showHoverSessionDetail = Boolean(inChat && activeSession && !mobile && !isSplitChat);
  const canDragTitlebar = hostChromeInset || (typeof window !== "undefined" && Boolean(window.webkit?.messageHandlers?.nanobotTitlebarDrag));
  const hasChatBreadcrumb = Boolean(inChat && (activeSession || activeTemporaryTitle));
  const hasSurfaceBreadcrumb = view === "settings" || view === "apps" || view === "automations" || view === "remote";
  useLiquidGlass(leftCapsuleRef, { rim: "along", refract: true });
  useLiquidGlass(detailCapsuleRef, { rim: "along", refract: true, enabled: showHoverSessionDetail });
  useLiquidGlass(rightCapsuleRef, { rim: "along", refract: true });

  return (
    <header
      data-testid="workspace-top-bar"
      data-workspace-topbar=""
      data-topbar-overlay={inChat ? "" : undefined}
      data-theme-surface
      onMouseDown={dragWindowFromBackground}
      className={cn(
        "group/topbar relative z-30 flex h-12 shrink-0 items-center justify-between gap-2 px-3 py-1.5 transition-colors sm:gap-3 sm:px-4",
        inChat
          ? cn("-mb-12", !canDragTitlebar && "pointer-events-none")
          : "-mb-3 bg-gradient-to-b to-transparent",
        !inChat && (view === "settings"
          ? "from-settings-canvas/85 from-15% via-settings-canvas/40 via-55%"
          : "from-background/80 from-15% via-background/35 via-55%"),
        hostChromeInset && "host-drag-region pl-[4.75rem]",
      )}
    >
      {/* Center: Widescreen Goal Island portal slot (avoids taking vertical space in conversation shell) */}
      {inChat && <div
        ref={onGoalHostChange}
        data-testid="topbar-goal-slot"
        className="host-no-drag thread-header-container pointer-events-none absolute inset-x-0 top-0 z-10 hidden h-10 md:block"
      />}

      {/* Left: Cat Mark + Interactive Arrow Breadcrumb floating glass capsule */}
      {(() => {
        const LeftRegion = hasChatBreadcrumb ? "nav" : "div";
        return (
      <LeftRegion
        aria-label={hasChatBreadcrumb ? t("workspace.navigation.breadcrumb") : undefined}
        className={cn(
          "relative z-20 flex min-w-0 items-center gap-1.5",
          showHoverSessionDetail ? "session-crumb-region" : "flex-1",
        )}
        data-menu-open={rootMenuOpen || switcherOpen || editing || undefined}
        onMouseDown={dragWindowFromBackground}
      >
        <div
          ref={leftCapsuleRef}
          data-testid="topbar-left-capsule"
          className={cn(
            "liquid-glass-capsule host-no-drag pointer-events-auto inline-flex h-9 max-w-full shrink items-center gap-0.5 rounded-full transition-colors",
            hasChatBreadcrumb || hasSurfaceBreadcrumb ? "min-w-0 px-1.5 pr-2.5" : "w-9 shrink-0 justify-center px-0",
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
            </span>
          }
        >
          <button
            type="button"
            data-testid="topbar-overview-button"
            aria-label={homeHintLabel}
            aria-keyshortcuts={sidebarShortcutAria("overview")}
            aria-current={view === "overview" ? "page" : undefined}
            onClick={() => onOpenOverview(null)}
            className="host-no-drag inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-transform duration-150 hover:scale-[1.04] active:scale-[0.96] focus-visible:outline-none"
          >
            <img
              src="/brand/nanobot_mark.svg"
              alt=""
              className="h-[23px] w-[23px] shrink-0 select-none object-contain"
              draggable={false}
            />
          </button>
        </HoverHint>

        {/* Compact mobile session title when in chat (< md) */}
        {mobile && inChat && (activeSession || activeTemporaryTitle) ? (
          <div className="flex min-w-0 flex-1 items-center gap-0.5 text-[13px] md:hidden">
            <BreadcrumbChevron className="h-3.5 w-3.5 shrink-0 text-muted-foreground/45" />
            {mobile && editor ? editor : <button
              type="button"
              onClick={() => onOpenOverview(activeSession?.project.id ?? null)}
              className="host-no-drag inline-flex min-w-0 items-baseline gap-1.5 py-0.5 font-medium text-foreground/85 transition-colors hover:text-foreground"
            >
              <MutedHandleBadge handle={activeSession?.session.handle} />
              <span className="truncate">
                {activeSession ? activeSession.title : activeTemporaryTitle}
              </span>
            </button>}
          </div>
        ) : null}

        {hasSurfaceBreadcrumb ? (
          <nav
            aria-label={t("workspace.navigation.breadcrumb")}
            className="flex min-w-0 translate-y-[1px] items-center gap-0.5 text-[13px] leading-none"
          >
            <DropdownMenu modal={false} open={rootMenuOpen} onOpenChange={setRootMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t("workspace.navigation.switchView")}
                  className={breadcrumbArrowClass}
                >
                  <span className={breadcrumbArrowWrapClass}>
                    <BreadcrumbChevron className="h-3.5 w-3.5" />
                  </span>
                </button>
              </DropdownMenuTrigger>
              {surfacesMenuContent}
            </DropdownMenu>
            <span className="truncate pl-0.5 font-medium text-foreground/90">
              {surfaces.find(item => item.id === view)?.label}
            </span>
          </nav>
        ) : null}

        {/* Interactive breadcrumb in Chat (desktop) */}
        {inChat && (activeSession || activeTemporaryTitle) ? (
          <div
            className={cn("hidden min-w-0 flex-1 translate-y-[1px] items-center gap-0.5 text-[13px] leading-none md:flex", !editing && "overflow-hidden")}
          >
            {activeSession ? (
              <>
                <button
                  type="button"
                  onClick={() => onOpenOverview(activeSession.project.id)}
                  className="host-no-drag inline-flex h-7 max-w-[8rem] shrink-0 items-center truncate px-0.5 text-muted-foreground/80 transition-colors hover:text-foreground focus-visible:outline-none xl:max-w-[11rem]"
                >
                  <span className="truncate">{activeSession.project.name}</span>
                </button>
                {projectsMenu}

                {isSplitChat && !mobile && editor ? editor : isSplitChat ? (
                  <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden pl-0.5">
                    {visiblePanes.map((pane) => {
                      const paneActive = pane.session.key === activeSession.session.key;
                      return (
                        <span key={pane.session.key} className="group/title inline-flex min-w-0 shrink items-center">
                          <button
                            type="button"
                            aria-current={paneActive ? "page" : undefined}
                            onClick={() => onSelectSession(pane.session.key)}
                            className={cn(
                              "host-no-drag inline-flex h-7 min-w-0 max-w-[9rem] shrink items-center gap-1.5 overflow-hidden rounded-md px-2 transition-colors xl:max-w-[12rem]",
                              paneActive
                                ? "bg-foreground/[0.055] font-medium text-foreground dark:bg-white/[0.08]"
                                : "text-muted-foreground/70 hover:text-foreground",
                            )}
                          >
                            {pane.attention !== "idle" ? (
                              <SessionStatusDot state={pane.attention} size="sm" />
                            ) : null}
                            <span className="truncate">{pane.title}</span>
                          </button>
                          {paneActive && renameAction}
                        </span>
                      );
                    })}
                  </div>
                ) : !showHoverSessionDetail ? (
                  <div className="flex min-w-0 flex-1 items-center gap-2 pl-0.5">
                    <MutedHandleBadge handle={activeSession.session.handle} />
                    {!mobile && editor ? editor : <span className="group/title inline-flex min-w-0 items-center gap-0.5">
                      <span className="truncate font-medium text-foreground/90">{activeSession.title}</span>
                      {renameAction}
                    </span>}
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

        {showHoverSessionDetail && activeSession ? (
          <div
            ref={detailCapsuleRef}
            data-edit-title={editing ? activeSession.title : undefined}
            className={cn(
              "session-crumb-detail liquid-glass-capsule host-no-drag hidden h-9 min-w-0 items-center gap-2 rounded-full px-3 text-[13px] leading-none md:inline-flex",
              editing ? "min-w-[14rem] max-w-[min(24rem,calc(50vw-9rem))]" : "max-w-[min(19rem,max(10rem,calc(50vw-11rem)))]",
            )}
          >
            <MutedHandleBadge handle={activeSession.session.handle} />
            {editor || <span className="inline-flex min-w-0 items-center gap-0.5">
              {renameKey ? <HoverHint content={t("chat.doubleClickRename")} side="bottom">
                <button ref={renameButton} type="button" aria-keyshortcuts="F2"
                  aria-label={`${t("chat.rename")}: ${activeSession.title}`}
                  className="host-no-drag h-7 min-w-0 cursor-text select-none truncate rounded-sm text-start font-medium text-foreground/90"
                  onDoubleClick={() => setEditingKey(renameKey)}
                  onClick={event => { if (event.detail === 0) setEditingKey(renameKey); }}
                  onKeyDown={event => { if (event.key === "F2") { event.preventDefault(); setEditingKey(renameKey); } }}
                >{activeSession.title}</button>
              </HoverHint> : <span className="min-w-0 truncate font-medium text-foreground/90">{activeSession.title}</span>}
              {switcher}
            </span>}
          </div>
        ) : null}
      </LeftRegion>
        );
      })()}

      <div className="pointer-events-auto flex h-9 shrink-0 items-center gap-2">
        <ActiveDialoguesPanel items={activeDialogues} mobile={mobile}
          visibleKeys={inChat ? visibleSessionKeys : undefined}
          onSelectSession={onSelectSession}
          onOpenOverview={view === "overview" ? undefined : () => onOpenOverview(null)} />

        <div
          ref={rightCapsuleRef}
          data-testid="topbar-right-capsule"
          className="liquid-glass-capsule host-no-drag flex h-9 shrink-0 items-center gap-0.5 rounded-full px-1.5 max-md:min-w-9 max-md:justify-center max-md:px-1"
        >
        {/* Active thread actions (Session automations, prompt search, pane layout, add pane, archive) */}
        <div className="flex h-7 shrink-0 items-center gap-0.5 [&:not(:has(button))]:hidden">
          {inChat && <div
            ref={setThreadActionsHost}
            data-testid="topbar-thread-actions"
            className="host-no-drag flex h-7 shrink-0 items-center gap-0.5 empty:hidden [&_button]:inline-flex [&_button]:h-7 [&_button]:w-7 [&_button]:items-center [&_button]:justify-center [&_button]:rounded-full [&_button]:p-0 [&_button]:text-muted-foreground/80 [&_button:hover]:bg-foreground/[0.06] [&_button:hover]:text-foreground dark:[&_button:hover]:bg-white/[0.09] [&_svg]:h-4 [&_svg]:w-4 max-md:[&_[data-prompt-navigator-trigger]]:hidden max-md:[&_[data-session-info-trigger]]:hidden"
          />}

          {archiveActive ? (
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

        {/* Quiet utility controls — gently recessed during active reading/chat on hover-capable devices */}
        <div
          className={cn(
            "flex h-7 items-center gap-0.5 transition-opacity duration-200",
            inChat && "media-hover:opacity-75 hover:opacity-100 focus-within:opacity-100 group-hover/topbar:opacity-100",
          )}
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
              onClick={onNewChat}
              className={cn(
                "host-no-drag h-7 w-7 rounded-full p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.09]",
                inChat && "hidden md:inline-flex",
              )}
            >
              <ComposeIcon className="h-4 w-4" />
            </Button>
          </HoverHint>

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

          <HostSwitcher
            collapsed
            menuSide="bottom"
            className="!min-h-0 !min-w-0 hidden h-7 w-7 rounded-full p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.09] md:inline-flex [&_span[aria-hidden]]:ring-background [&_svg]:h-4 [&_svg]:w-4"
          />

          {/* Mobile (< md) overflow menu so Chat actions + Search, Host, Apps, Automations, Settings & Theme stay uncluttered */}
          <div className="flex items-center md:hidden">
            <DropdownMenu open={mobileMenuOpen} onOpenChange={(next) => {
              if (next) {
                setHasPromptNavigator(Boolean(threadActionsHostRef.current?.querySelector("[data-prompt-navigator-available]")));
                setHasSessionInfo(Boolean(threadActionsHostRef.current?.querySelector("[data-session-info-trigger]")));
              }
              setMobileMenuOpen(next);
            }}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  ref={mobileMenuButton}
                  data-testid="topbar-mobile-menu"
                  aria-label={t("common.more")}
                  className="icon-action host-no-drag relative inline-flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground data-[state=open]:text-foreground dark:hover:bg-white/[0.09] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <MoreHorizontal className="h-4 w-4" aria-hidden />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48" onCloseAutoFocus={event => {
                if (pendingMenuRename.current) {
                  event.preventDefault();
                  setEditingKey(pendingMenuRename.current);
                  pendingMenuRename.current = null;
                }
              }}>
                {inChat ? (
                  <>
                    <DropdownMenuItem onSelect={onNewChat}>
                      <ComposeIcon className="h-3.5 w-3.5" />
                      {t("sidebar.newChat")}
                    </DropdownMenuItem>
                    {hasPromptNavigator ? (
                      <DropdownMenuItem onSelect={() => requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("nanobot:open-prompt-navigator")))}>
                        <PromptNavigationIcon className="h-3.5 w-3.5" />
                        {t("thread.promptNavigator.open")}
                      </DropdownMenuItem>
                    ) : null}
                    {hasSessionInfo ? (
                      <DropdownMenuItem onSelect={() => requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("nanobot:open-session-info")))}>
                        <CalendarClock className="h-3.5 w-3.5" />
                        {t("thread.sessionInfo.automations")}
                      </DropdownMenuItem>
                    ) : null}
                    {renameKey && <DropdownMenuItem onSelect={() => { pendingMenuRename.current = renameKey; }}>
                      <Pencil className="h-3.5 w-3.5" />
                      {t("chat.rename")}
                    </DropdownMenuItem>}
                    {archiveActive ? (
                      <DropdownMenuItem onSelect={archiveActive}>
                        <ArchiveActionIcon className="h-3.5 w-3.5" aria-hidden />
                        {archiveLabel}
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuSeparator />
                  </>
                ) : null}
                <DropdownMenuItem onSelect={onOpenSearch}>
                  <SearchIcon className="h-3.5 w-3.5" />
                  {t("sidebar.searchAria")}
                </DropdownMenuItem>
                <HostSwitcherMenuItem onOpenSheet={() => setHostSheetOpen(true)} />
                <DropdownMenuItem onSelect={onOpenApps}>
                  <AppsIcon className="h-3.5 w-3.5" />
                  {t("sidebar.apps")}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onOpenAutomations}>
                  <AutomationsIcon className="h-3.5 w-3.5" />
                  {t("sidebar.automations")}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onOpenSettings}>
                  <SettingsIcon className="h-3.5 w-3.5" />
                  {t("sidebar.settings")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onToggleTheme}>
                  <ThemeToggleIcon theme={theme} className="h-3.5 w-3.5" />
                  {themeToggleLabel}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <HostSwitcherSheet open={hostSheetOpen} onOpenChange={setHostSheetOpen} />
          </div>

          <div className="hidden h-7 items-center gap-0.5 md:flex">
            <HoverHint
              side="bottom"
              content={
                <span className="flex items-center gap-3">
                  <span>{t("sidebar.apps")}</span>
                  <kbd className="font-sans text-muted-foreground">
                    {sidebarShortcutLabel("apps", apple)}
                  </kbd>
                </span>
              }
            >
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("sidebar.apps")}
                aria-keyshortcuts={sidebarShortcutAria("apps")}
                aria-current={view === "apps" ? "page" : undefined}
                onClick={onOpenApps}
                onPointerEnter={onSettingsIntent}
                onFocus={onSettingsIntent}
                className={cn(
                  "host-no-drag h-7 w-7 rounded-full p-0 hover:bg-foreground/[0.06] dark:hover:bg-white/[0.09]",
                  view === "apps"
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <AppsIcon className="h-4 w-4" />
              </Button>
            </HoverHint>

            <HoverHint
              side="bottom"
              content={
                <span className="flex items-center gap-3">
                  <span>{t("sidebar.automations")}</span>
                  <kbd className="font-sans text-muted-foreground">
                    {sidebarShortcutLabel("automations", apple)}
                  </kbd>
                </span>
              }
            >
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("sidebar.automations")}
                aria-keyshortcuts={sidebarShortcutAria("automations")}
                aria-current={view === "automations" ? "page" : undefined}
                onClick={onOpenAutomations}
                onPointerEnter={onSettingsIntent}
                onFocus={onSettingsIntent}
                className={cn(
                  "host-no-drag h-7 w-7 rounded-full p-0 hover:bg-foreground/[0.06] dark:hover:bg-white/[0.09]",
                  view === "automations"
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <AutomationsIcon className="h-4 w-4" />
              </Button>
            </HoverHint>

            <HoverHint
              side="bottom"
              content={
                <span className="flex items-center gap-3">
                  <span>{t("sidebar.settings")}</span>
                  <kbd className="font-sans text-muted-foreground">
                    {sidebarShortcutLabel("settings", apple)}
                  </kbd>
                </span>
              }
            >
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("sidebar.settings")}
                aria-keyshortcuts={sidebarShortcutAria("settings")}
                aria-current={view === "settings" ? "page" : undefined}
                onClick={onOpenSettings}
                onPointerEnter={onSettingsIntent}
                onFocus={onSettingsIntent}
                className={cn(
                  "host-no-drag h-7 w-7 rounded-full p-0 hover:bg-foreground/[0.06] dark:hover:bg-white/[0.09]",
                  view === "settings"
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <SettingsIcon className="h-4 w-4" />
              </Button>
            </HoverHint>

            <HoverHint content={themeToggleLabel} side="bottom">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={themeToggleLabel}
                onClick={onToggleTheme}
                className="host-no-drag h-7 w-7 rounded-full p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.09]"
              >
                <ThemeToggleIcon theme={theme} className="h-4 w-4" />
              </Button>
            </HoverHint>
          </div>
        </div>
        </div>
      </div>
    </header>
  );
}
