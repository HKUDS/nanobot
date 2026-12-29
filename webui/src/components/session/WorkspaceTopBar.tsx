import { type MouseEvent, type ReactNode, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  AppsIcon,
  ArchiveIcon,
  ArchiveRestore,
  ArrowLeft,
  AutomationsIcon,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Columns2,
  ComposeIcon,
  CornerDownRight,
  Globe2,
  type IconComponent,
  MessageCircleMore,
  MoreHorizontal,
  Pencil,
  PromptNavigationIcon,
  SearchIcon,
  SettingsIcon,
  SkillsIcon,
  X,
} from "@/icons";
import { isUnsentDraftKey } from "@/application/composer/draft";
import { ThemeToggleIcon } from "@/components/icons/ThemeToggleIcon";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import { SidebarTopicRename } from "@/components/SidebarTopicRename";
import { UpdateNotice } from "@/components/UpdateNotice";
import { HostNavigationContext } from "@/components/remote/host-navigation";
import { LazyHostSwitcher, LazyHostSwitcherMenuItem, LazyHostSwitcherSheet } from "@/components/remote/LazyHostSwitcher";
import { MutedHandleBadge, SessionStatusDot } from "@/components/session/SessionVisuals";
import { canArchive } from "@/application/topics/overview";
import { ActiveDialoguesPanel } from "@/components/session/ActiveDialoguesPanel";
import { PaneMenuRow } from "@/components/workbench/PaneWorkbench";
import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
import type { SettingsSectionKey } from "@/components/settings/contracts";
import { currentLocale, setAppLanguage } from "@/i18n";
import { persistLocale, supportedLocales } from "@/i18n/config";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HoverHint } from "@/components/ui/hover-hint";
import { RollingNumber, SegmentedHighlight } from "@/components/ui/motion-primitives";
import {
  type EnrichedSession,
  isChannelWorkspace,
  type OverviewScope,
  type SessionIntelligenceSnapshot,
} from "@/lib/session-intelligence";
import { deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import { useWorkspaceCommand } from "@/hooks/useWorkspaceCommand";
import { isApplePlatform } from "@/lib/keyboard-platform";
import { matchShortcut, shortcutAria, shortcutLabel, type Shortcut } from "@/lib/shortcuts";
import type { UpdateMethod } from "@/lib/endpoints/updates";
import { resolveParentSession } from "@/lib/subagent-tasks";
import type { ChatSummary } from "@/lib/types";
import type { ShellView } from "@/shell-route";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";

const breadcrumbArrowClass = "host-no-drag touch-target-hit group/crumb inline-flex h-6 w-5 [@media(pointer:coarse)]:h-8 shrink-0 items-center justify-center rounded-full text-muted-foreground/55 transition-colors duration-150 hover:bg-foreground/[0.055] hover:text-foreground data-[state=open]:text-foreground dark:hover:bg-white/[0.09] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const sessionMenuClass = "w-[17rem] max-h-[min(var(--radix-dropdown-menu-content-available-height),20rem)]";
const menuSectionLabelClass = "px-2.5 pb-0.5 pt-1 text-[11px] font-medium tracking-[0.02em] text-muted-foreground/75";

function useMenuState() {
  const [open, onOpenChange] = useState(false);
  return { open, onOpenChange };
}

export function breadcrumbMenuAlignOffset(
  capsuleRect: Pick<DOMRect, "left" | "right">,
  buttonRect: Pick<DOMRect, "left" | "right">,
  rtl: boolean,
): number {
  return rtl ? buttonRect.right - capsuleRect.right : capsuleRect.left - buttonRect.left;
}

function BreadcrumbMenu({ label, open, onOpenChange, className, testId, children, alignToCapsule = true }: {
  label: string; open: boolean; onOpenChange: (open: boolean) => void;
  className: string; testId?: string; children: ReactNode; alignToCapsule?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [offset, setOffset] = useState(0);
  return <DropdownMenu modal={false} open={open} onOpenChange={next => {
    const button = trigger.current;
    const capsule = alignToCapsule && button?.closest(".liquid-glass-capsule");
    if (next && button && capsule) {
      const dir = button.closest<HTMLElement>("[dir]")?.dir;
      const rtl = getComputedStyle(button).direction === "rtl"
        || (dir === "rtl" || dir === "ltr" ? dir === "rtl" : document.documentElement.dir === "rtl");
      setOffset(breadcrumbMenuAlignOffset(capsule.getBoundingClientRect(), button.getBoundingClientRect(), rtl));
    }
    onOpenChange(next);
  }}>
    <DropdownMenuTrigger asChild>
      <button type="button" ref={trigger} aria-label={label} data-testid={testId}
        className={alignToCapsule ? "host-no-drag touch-target-hit group/crumb inline-flex h-6 w-5 [@media(pointer:coarse)]:h-8 shrink-0 items-center justify-center rounded-full text-muted-foreground/70 hover:text-foreground data-[state=open]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" : breadcrumbArrowClass}>
        <ChevronRight className={cn(
          "h-3.5 w-3.5 transition-transform duration-150 motion-reduce:transition-none ease-out",
          open ? "rotate-90" : "rtl:rotate-180",
        )} />
      </button>
    </DropdownMenuTrigger>
    {(alignToCapsule || open) && <DropdownMenuContent align="start" alignOffset={alignToCapsule ? offset : undefined}
      sideOffset={8} className={className} data-testid={testId && `${testId}-popover`}>{children}</DropdownMenuContent>}
  </DropdownMenu>;
}

function dragWindowFromBackground(event: MouseEvent<HTMLElement>) {
  if (event.button !== 0 || !event.nativeEvent.isTrusted || event.target !== event.currentTarget) return;
  const drag = window.webkit?.messageHandlers?.nanobotTitlebarDrag;
  if (!drag) return;
  event.preventDefault();
  drag.postMessage(null);
}

function navigationItemClass(current: boolean) {
  return cn("gap-2 rounded-[9px] py-1.5", current ? "font-medium text-foreground" : "text-foreground/70 focus:text-foreground");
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
  onOpenSearch: () => void;
  onOpenShortcuts?: () => void;
  onTogglePin?: (key: string) => void;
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

export function WorkspaceTopBar(props: WorkspaceTopBarProps) {
  const {
    view,
    activeSettingsSection,
    intelligence,
    mobile,
    temporarySessions = [],
    activeSession,
    activeTemporaryTitle,
    activeTemporaryKey,
    visibleSessionKeys,
    groupPanes,
    hostChromeInset = false,
    onOpenOverview,
    onSelectSession,
    onDetachPane,
    onCloseTemporaryChat,
    onNewChatInProject,
    onThreadActionsHostChange,
  } = props;
  const { t } = useTranslation();
  const hostPicker = useContext(HostNavigationContext);
  const apple = isApplePlatform();
  const rootMenu = useMenuState();
  const switcherMenu = useMenuState();
  const compactMenu = useMenuState();
  const mobileTopicMenu = useMenuState();
  const hostSheet = useMenuState();
  const [globalMenuOpen, setGlobalMenuOpen] = useState(false);
  const [threadActions, setThreadActions] = useState({ promptNavigator: false, sessionInfo: false });
  const threadActionsHostRef = useRef<HTMLDivElement | null>(null);
  const setThreadActionsHost = useCallback((element: HTMLDivElement | null) => {
    threadActionsHostRef.current = element;
    onThreadActionsHostChange?.(element);
  }, [onThreadActionsHostChange]);

  function refreshThreadActions() {
    const host = threadActionsHostRef.current;
    setThreadActions({
      promptNavigator: Boolean(host?.querySelector("[data-prompt-navigator-available]")),
      sessionInfo: Boolean(host?.querySelector("[data-session-info-trigger]")),
    });
  }

  function changeGlobalMenu(open: boolean) {
    if (open) {
      refreshThreadActions();
      props.onSettingsIntent?.();
    }
    setGlobalMenuOpen(open);
  }

  function changeMobileTopicMenu(open: boolean) {
    if (open) refreshThreadActions();
    mobileTopicMenu.onOpenChange(open);
  }

  const inChat = view === "chat";
  const overlayTopBar = inChat || view === "overview";
  const hasChatBreadcrumb = Boolean(inChat && (activeSession || activeTemporaryTitle));
  const onUnifiedHero = overlayTopBar && !hasChatBreadcrumb;
  const channelChat = activeSession?.session.kind === "channel";
  const showNewChatButton = !onUnifiedHero && !(inChat && channelChat);
  const canJumpToTopics = onUnifiedHero && (intelligence.open.length > 0 || temporarySessions.length > 0);
  const activeKey = activeSession?.session.key ?? null;
  const visiblePanes = Array.from(visibleSessionKeys).flatMap(key => intelligence.byKey.get(key) ?? []);
  const activeGroupPanes = groupPanes?.length ? groupPanes : visiblePanes;
  const isSplitChat = inChat && !mobile && visiblePanes.length > 1;
  const isCompactSplitChat = inChat && mobile && activeGroupPanes.length > 1;
  const paneNumber = Math.max(0, activeGroupPanes.findIndex(pane => pane.session.key === activeKey)) + 1;
  const showSessionDetail = Boolean(inChat && activeSession && !mobile && !isSplitChat);
  const parentProvenance = useMemo(() => {
    const key = activeSession?.session.parentSessionKey;
    const parent = key ? intelligence.byKey.get(key) : null;
    return resolveParentSession(activeSession?.session, parent ? { handle: parent.session.handle, title: parent.title } : null);
  }, [activeSession, intelligence.byKey]);

  const renameKey = channelChat ? null : activeKey;
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const mobileTitleButton = useRef<HTMLButtonElement>(null);
  const pendingMenuRename = useRef<string | null>(null);
  const pendingMobileRename = useRef<string | null>(null);
  const renameReturnFocusRef = useRef<"globalMenu" | "mobileTitle" | null>(null);
  const pendingPromptNavigator = useRef(false);
  const pendingShortcuts = useRef(false);
  const globalMenuButton = useRef<HTMLButtonElement>(null);
  if (editingKey && (!inChat || editingKey !== renameKey)) setEditingKey(null);
  const editing = editingKey !== null && editingKey === renameKey;
  const editor = editing && activeSession && (
    <div className="host-no-drag relative min-w-0 max-w-md flex-1 leading-normal [&_[role=alert]]:absolute [&_[role=alert]]:rounded-md [&_[role=alert]]:bg-background">
      <SidebarTopicRename key={editingKey} title={activeSession.title}
        onSave={title => props.onRequestRename(editingKey, title)}
        onClose={reason => {
          setEditingKey(current => current === editingKey ? null : current);
          const returnTarget = renameReturnFocusRef.current;
          renameReturnFocusRef.current = null;
          if ((mobile && reason !== "outside") || reason === "cancel") {
            const target = mobile
              ? (returnTarget === "mobileTitle" ? mobileTitleButton : globalMenuButton)
              : renameButton;
            requestAnimationFrame(() => target.current?.focus());
          }
        }} />
    </div>
  );
  const detachLabel = (title: string) => t("workbench.detachPaneNamed", { defaultValue: "Remove {{title}} from split", title });

  function sessionTitle({ session: { key }, title }: EnrichedSession) {
    const current = key === activeKey;
    if (current && !renameKey) return <span key={key} className="min-w-0 truncate font-medium text-foreground/90">{title}</span>;
    const button = (
      <HoverHint key={key} content={shortcutHint("rename", t("chat.doubleClickRename"))} side="bottom" enabled={current}>
        <button type="button" ref={current ? renameButton : undefined}
          aria-current={isSplitChat && current ? "page" : undefined}
          aria-keyshortcuts={current ? shortcutAria("rename") : undefined}
          aria-label={current ? `${t("chat.rename")}: ${title}` : undefined}
          className={isSplitChat ? cn(
            "min-w-0 flex-1 select-none truncate rounded-sm text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            current ? "cursor-text font-medium text-foreground" : "cursor-pointer",
          ) : cn("host-no-drag h-7 min-w-0 select-none truncate rounded-sm text-start",
            current ? "cursor-text font-medium text-foreground/90" : "text-muted-foreground/70 hover:text-foreground")}
          onClick={event => {
            if (!current) onSelectSession(key);
            else if (event.detail === 0) setEditingKey(key);
          }}
          onDoubleClick={() => { if (current) setEditingKey(key); }}
          onKeyDown={event => {
            if (!current || matchShortcut(event.nativeEvent) !== "rename") return;
            event.preventDefault();
            setEditingKey(key);
          }}
        >{title}</button>
      </HoverHint>
    );
    if (!isSplitChat) return button;
    return (
      <div key={key} className={cn(
        "group/pane host-no-drag relative isolate inline-flex h-7 max-w-[10.5rem] min-w-0 items-center gap-0.5 rounded-full transition-colors xl:max-w-[13.5rem]",
        onDetachPane ? "ps-3 pe-1" : "px-3",
        current ? "text-foreground" : "text-muted-foreground/75 hover:bg-foreground/[0.045] hover:text-foreground dark:hover:bg-white/[0.06]",
      )}>
        {current && <SegmentedHighlight layoutId="topbar-split-pill"
          className="pointer-events-none absolute inset-0 -z-[1] rounded-full bg-foreground/[0.075] dark:bg-white/[0.11]" />}
        {button}
        {onDetachPane && <HoverHint content={t("workbench.detachPaneHint", { defaultValue: "Remove from split (keeps topic)" })} side="bottom">
          <button type="button" data-testid={`topbar-detach-pane-${key}`} aria-label={detachLabel(title)}
            onClick={event => {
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
        </HoverHint>}
      </div>
    );
  }

  const currentProjectSessions = useMemo(() => {
    if (!activeSession) return intelligence.open.filter(item => item.session.kind !== "channel");
    return intelligence.projects.find(group => group.project.id === activeSession.project.id)?.openSessions ?? [];
  }, [activeSession, intelligence.open, intelligence.projects]);
  const otherSessions = currentProjectSessions.filter(item => item.session.key !== activeKey).slice(0, 20);
  const otherTemporarySessions = channelChat ? [] : temporarySessions.filter(item => item.key !== activeTemporaryKey);
  const hasSwitchTarget = otherSessions.length > 0 || otherTemporarySessions.length > 0;
  if (switcherMenu.open && !hasSwitchTarget) switcherMenu.onOpenChange(false);

  function sessionMenuItem(row: { kind: "temporary"; chat: ChatSummary } | { kind: "session" | "pane"; pane: EnrichedSession }) {
    const saved = row.kind !== "temporary";
    const key = saved ? row.pane.session.key : row.chat.key;
    const title = saved ? row.pane.title : deriveTemporaryChatTitle(row.chat.preview, t("temporaryChat.title"));
    const handle = saved && row.pane.session.handle;
    const current = saved && key === activeKey;
    const onSelect = () => onSelectSession(key);
    const label = <>
      {handle && <SessionHandleLabel id={handle.id} className="max-w-24 shrink-0 truncate font-mono text-ui-micro font-normal">
        @{handle.name}
      </SessionHandleLabel>}
      {!saved && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500/75" aria-hidden />}
      <span className={saved ? "min-w-0 flex-1 truncate" : "truncate"}>{title}</span>
    </>;
    if (row.kind === "session") return (
      <DropdownMenuItem key={key} textValue={title} onSelect={onSelect} className={cn(current && "font-medium text-foreground")}>
        {label}
        {row.pane.attention !== "idle" && <SessionStatusDot state={row.pane.attention} size="sm" />}
        {current && <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden />}
      </DropdownMenuItem>
    );
    const onRemove = saved ? onDetachPane : onCloseTemporaryChat;
    return (
      <PaneMenuRow key={key} current={current} onSelect={onSelect}
        removeLabel={saved ? detachLabel(title) : t("temporaryChat.closeAction", { title })}
        onRemove={onRemove && (() => {
          if (saved) compactMenu.onOpenChange(false);
          else {
            switcherMenu.onOpenChange(false);
            mobileTopicMenu.onOpenChange(false);
          }
          onRemove(key);
        })}>
        {label}
      </PaneMenuRow>
    );
  }

  function newTopicMenuItem(project?: EnrichedSession["project"]) {
    if (isChannelWorkspace(project?.id)) return null;
    function startTopic() {
      if (!project || !onNewChatInProject) props.onNewChat();
      else if (!project.isGeneral && project.path) onNewChatInProject(project.path, project.name);
      else onNewChatInProject();
    }
    return (
      <DropdownMenuItem onSelect={startTopic} className="font-medium text-foreground/85 focus:text-foreground">
        <ComposeIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{t("sidebar.newChat")}</span>
      </DropdownMenuItem>
    );
  }

  const switcher = hasSwitchTarget && (
    <BreadcrumbMenu {...switcherMenu} label={t("workspace.navigation.switchSession")} testId="topbar-session-switcher" className={sessionMenuClass}>
      {switcherMenu.open && <>
        {newTopicMenuItem(activeSession?.project)}
        {otherTemporarySessions.map(chat => sessionMenuItem({ kind: "temporary", chat }))}
        {otherTemporarySessions.length > 0 && otherSessions.length > 0 && <DropdownMenuSeparator />}
        {otherSessions.map(pane => sessionMenuItem({ kind: "session", pane }))}
      </>}
    </BreadcrumbMenu>
  );
  const projectsMenu = (
    <BreadcrumbMenu {...rootMenu} label={t("workspace.navigation.switchProject")} className="zen-no-scrollbar w-56">
      {rootMenu.open && inChat && intelligence.projects.map(({ project, openSessions }) => {
        const current = project.id === activeSession?.project.id;
        if (!current && !openSessions.length) return null;
        return (
          <DropdownMenuSub key={project.id}>
            <DropdownMenuSubTrigger className={navigationItemClass(current)} onClick={() => {
              rootMenu.onOpenChange(false);
              onOpenOverview({ projectId: project.id });
            }}>
              <span className="min-w-0 flex-1 truncate">{project.name}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className={`zen-no-scrollbar ${sessionMenuClass}`}>
              {newTopicMenuItem(project)}
              {openSessions.slice(0, 20).map(pane => sessionMenuItem({ kind: "session", pane }))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        );
      })}
    </BreadcrumbMenu>
  );

  const hasGlobalMenuSurface = view === "settings" || view === "apps" || view === "automations";
  const hasSurfaceBreadcrumb = hasGlobalMenuSurface || view === "remote";
  const currentSurface = view === "apps" && (activeSettingsSection === "skills" || activeSettingsSection === "channels")
    ? activeSettingsSection : hasSurfaceBreadcrumb ? view : null;
  const surfaces = {
    chat: { label: t("settings.backToChat"), onSelect: props.onBackToChat },
    overview: { label: t("workspace.navigation.home"), onSelect: () => onOpenOverview("all") },
    apps: { label: t("sidebar.apps"), onSelect: props.onOpenApps, Icon: AppsIcon },
    skills: { label: t("settings.nav.skills"), onSelect: props.onOpenSkills ?? props.onOpenApps, Icon: SkillsIcon },
    channels: { label: t("settings.nav.channels"), onSelect: props.onOpenChannels ?? props.onOpenApps, Icon: MessageCircleMore },
    automations: { label: t("sidebar.automations"), onSelect: props.onOpenAutomations, Icon: AutomationsIcon },
    remote: { label: t("remote.title"), onSelect: view === "remote" ? undefined : hostPicker?.manage },
    settings: { label: t("sidebar.settings"), onSelect: props.onOpenSettings, Icon: SettingsIcon },
  };

  function surfaceItem(id: keyof typeof surfaces, menu: "breadcrumb" | "global" = "breadcrumb") {
    const global = menu === "global";
    const item = surfaces[id];
    const current = currentSurface === id;
    const Icon = global && "Icon" in item ? item.Icon : null;
    const shortcut = global && !mobile && (id === "apps" || id === "automations" || id === "settings") ? id : undefined;
    return (
      <DropdownMenuItem key={id} aria-current={current ? "page" : undefined} onSelect={item.onSelect}
        aria-keyshortcuts={shortcut && shortcutAria(shortcut)}
        className={global ? cn(current && "font-medium text-foreground") : navigationItemClass(current)}
      >
        {Icon && <Icon className="h-4 w-4" />}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {current ? <Check className={global ? "h-3.5 w-3.5 shrink-0" : "h-3.5 w-3.5 shrink-0 text-foreground/85"} aria-hidden />
          : shortcut && <kbd className="ms-auto font-sans text-ui-micro text-muted-foreground/75">{shortcutLabel(shortcut, apple)}</kbd>}
      </DropdownMenuItem>
    );
  }

  const overviewIntent = { onPointerEnter: props.onOverviewIntent, onFocus: props.onOverviewIntent };
  const projectButton = {
    ...overviewIntent,
    onClick: () => onOpenOverview(activeSession ? { projectId: activeSession.project.id } : "all"),
  };
  const closeTemporary = !activeSession && activeTemporaryKey && onCloseTemporaryChat
    ? () => onCloseTemporaryChat(activeTemporaryKey) : undefined;
  const archiveActive = inChat && activeSession && !isUnsentDraftKey(activeKey)
    && (activeSession.archived || canArchive(activeSession))
    ? () => props.onArchiveSession(activeSession.session.key, !activeSession.archived) : undefined;
  const closeLabel = t("temporaryChat.closeAction", { title: activeTemporaryTitle ?? t("temporaryChat.title") });

  function adjacent(rows: readonly EnrichedSession[], step: number) {
    if (!inChat || rows.length < 2) return;
    const index = rows.findIndex(row => row.session.key === activeKey);
    if (index < 0) return;
    return () => onSelectSession(rows[(index + step + rows.length) % rows.length].session.key);
  }
  useWorkspaceCommand("previous", adjacent(currentProjectSessions, -1));
  useWorkspaceCommand("next", adjacent(currentProjectSessions, 1));
  useWorkspaceCommand("previousPane", adjacent(activeGroupPanes, -1));
  useWorkspaceCommand("nextPane", adjacent(activeGroupPanes, 1));
  useWorkspaceCommand("detach", inChat && activeKey && activeGroupPanes.length > 1 && onDetachPane
    ? () => onDetachPane(activeKey) : undefined);
  useWorkspaceCommand("archive", !activeSession?.archived ? archiveActive : undefined);
  useWorkspaceCommand("rename", inChat && renameKey && !editing ? () => setEditingKey(renameKey) : undefined);
  useWorkspaceCommand(activeSession?.pinned ? "unpin" : "pin", inChat && activeKey && !activeSession?.archived && props.onTogglePin
    ? () => props.onTogglePin?.(activeKey) : undefined);

  function openThreadAction(name: string) {
    return () => requestAnimationFrame(() => window.dispatchEvent(new CustomEvent(name)));
  }

  function menuAction(Icon: IconComponent, label: string, run: () => void, id?: Shortcut) {
    return <DropdownMenuItem onSelect={run} aria-keyshortcuts={id && shortcutAria(id)}>
      <Icon className="h-4 w-4" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {id && !mobile && <kbd aria-hidden className="ms-auto font-sans text-ui-micro text-muted-foreground/75" dir="ltr">
        {id === "shortcuts" ? "?" : shortcutLabel(id, apple)}
      </kbd>}
    </DropdownMenuItem>;
  }

  function shortcutHint(id: Shortcut, label: string) {
    return (
      <span className="flex items-center gap-3">
        <span>{label}</span>
        <kbd className="font-sans text-muted-foreground">{shortcutLabel(id, apple)}</kbd>
        {id === "overview" && canJumpToTopics && <span>{t("chat.groups.all")} <kbd>↓</kbd></span>}
      </span>
    );
  }

  function toolbarAction(id: "newChat" | "search", testId: string, Icon: IconComponent, label: string, run?: () => void) {
    if (!run) return {};
    const button = (
      <HoverHint side="bottom" content={shortcutHint(id, label)}>
        <Button type="button" variant="ghost" size="icon" data-testid={testId} aria-label={label}
          aria-keyshortcuts={shortcutAria(id)}
          {...(id === "newChat" && overviewIntent)} onClick={run}
          className={cn(
            "host-no-drag",
            id === "newChat" ? "h-8 w-8" : "hidden h-7 w-7",
            "rounded-full p-0 text-muted-foreground",
            "hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.09]",
            id === "newChat" ? "md:h-7 md:w-7" : "md:inline-flex",
            id === "newChat" && inChat && "hidden md:inline-flex",
          )}
        >
          <Icon className="h-4 w-4" />
        </Button>
      </HoverHint>
    );
    return { button, item: menuAction(Icon, label, run) };
  }

  const shortcutsItem = props.onOpenShortcuts && menuAction(CircleHelp, t("shortcuts.title"), () => { pendingShortcuts.current = true; }, "shortcuts");
  const newChat = toolbarAction("newChat", "topbar-new-chat-button", ComposeIcon, t("sidebar.newChat"), showNewChatButton ? props.onNewChat : undefined);
  const search = toolbarAction("search", "topbar-search-button", SearchIcon, t("sidebar.searchAria"), props.onOpenSearch);
  const showBackToChat = hasSurfaceBreadcrumb && Boolean(props.onBackToChat);
  const leftCapsuleRef = useRef<HTMLDivElement>(null);
  const backCapsuleRef = useRef<HTMLButtonElement>(null);
  const detailCapsuleRef = useRef<HTMLDivElement>(null);
  const rightCapsuleRef = useRef<HTMLDivElement>(null);
  useLiquidGlass(leftCapsuleRef, { rim: "along", refract: true });
  useLiquidGlass(backCapsuleRef, { rim: "along", refract: true, enabled: showBackToChat });
  useLiquidGlass(detailCapsuleRef, { rim: "along", refract: true, enabled: showSessionDetail });
  useLiquidGlass(rightCapsuleRef, { rim: "along", refract: true });
  const canDragTitlebar = hostChromeInset || (typeof window !== "undefined" && Boolean(window.webkit?.messageHandlers?.nanobotTitlebarDrag));

  function capsuleEndPadding() {
    if (!hasChatBreadcrumb) return "pe-3.5";
    if (mobile) return isCompactSplitChat || closeTemporary ? "pe-1" : "pe-2.5";
    if (showSessionDetail) return "pe-0";
    if (activeSession) return hasSwitchTarget ? "pe-2" : "pe-1";
    return closeTemporary || hasSwitchTarget ? "pe-2" : "pe-3.5";
  }

  const mobileNewTopicItem = newTopicMenuItem(activeSession?.project);
  const hasMobileTopicActions = Boolean(renameKey || threadActions.sessionInfo || archiveActive || closeTemporary);
  const hasMobileTopicTargets = Boolean(mobileNewTopicItem || hasSwitchTarget);
  const hasMobileOverflowTopicItems = Boolean(
    inChat && (newChat.item || threadActions.promptNavigator || threadActions.sessionInfo || renameKey || closeTemporary || archiveActive),
  );

  return (
    <header
      data-testid="workspace-top-bar"
      data-workspace-topbar={mobile ? "mobile" : "desktop"}
      data-topbar-overlay={overlayTopBar ? "" : undefined}
      data-theme-surface
      onMouseDown={dragWindowFromBackground}
      className={cn(
        "group/topbar relative z-30 flex h-12 shrink-0 items-center justify-between gap-2 px-[var(--page-gutter)] py-1.5 transition-colors sm:gap-3",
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
        ref={props.onGoalHostChange}
        data-testid="topbar-goal-slot"
        className="host-no-drag thread-header-container pointer-events-none absolute inset-x-0 top-0 z-10 hidden h-10 md:block"
      />}

      <div
        role={hasChatBreadcrumb ? "navigation" : undefined}
        aria-label={hasChatBreadcrumb ? t("workspace.navigation.breadcrumb") : undefined}
        className={cn(
          "relative z-20 flex min-w-0 items-center gap-1.5",
          !showSessionDetail && "flex-1",
        )}
        onMouseDown={dragWindowFromBackground}
      >
        <div
          ref={leftCapsuleRef}
          data-testid="topbar-left-capsule"
          className={cn(
            "liquid-glass-capsule host-no-drag pointer-events-auto inline-flex h-9 max-w-full shrink items-center gap-0.5 rounded-full transition-colors",
            hasChatBreadcrumb || hasSurfaceBreadcrumb
              ? cn("min-w-0 ps-0.5 md:ps-1", capsuleEndPadding())
              : "w-9 shrink-0 justify-center px-0",
          )}
        >
          <HoverHint side="bottom" content={shortcutHint("overview", surfaces.overview.label)}>
            <button type="button" data-testid="topbar-overview-button" aria-label={surfaces.overview.label}
              aria-keyshortcuts={canJumpToTopics ? `${shortcutAria("overview")} ArrowDown` : shortcutAria("overview")}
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
              {...overviewIntent} onClick={surfaces.overview.onSelect}
              className="host-no-drag inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-transform duration-150 motion-reduce:transition-none motion-safe:active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-7 md:w-7"
            >
              <img src="/brand/nanobot_mark.svg" alt="" className="h-[21px] w-[21px] shrink-0 select-none object-contain" draggable={false} />
            </button>
          </HoverHint>

          {mobile && hasChatBreadcrumb && (
            <div className="flex min-w-0 flex-1 items-center gap-0.5 text-ui md:hidden">
              <button
                type="button"
                data-testid="topbar-mobile-back"
                aria-label={activeSession ? `${t("common.back")}: ${activeSession.project.name}` : t("common.back")}
                {...projectButton}
                className="host-no-drag touch-target-hit inline-flex h-7 w-7 [@media(pointer:coarse)]:h-8 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronLeft className="h-3.5 w-3.5 shrink-0 rtl:rotate-180" aria-hidden />
              </button>
              <span aria-hidden className="h-3.5 w-px shrink-0 bg-border/60" />
              {editor || (
                <DropdownMenu open={mobileTopicMenu.open} onOpenChange={changeMobileTopicMenu} modal={false}>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      ref={mobileTitleButton}
                      data-testid="topbar-mobile-topic-trigger"
                      className="host-no-drag inline-flex min-w-0 items-center gap-1 rounded-sm px-1 py-1 font-medium text-foreground/85 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <MutedHandleBadge handle={activeSession?.session.handle} />
                      <span className="truncate">{activeSession ? activeSession.title : activeTemporaryTitle}</span>
                      <ChevronDown className={cn(
                        "h-3 w-3 shrink-0 text-muted-foreground/65 transition-transform duration-150 motion-reduce:transition-none",
                        mobileTopicMenu.open && "rotate-180",
                      )} aria-hidden />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    sideOffset={8}
                    data-testid="topbar-mobile-topic-popover"
                    className={sessionMenuClass}
                    onCloseAutoFocus={event => {
                      if (pendingMobileRename.current) {
                        event.preventDefault();
                        renameReturnFocusRef.current = "mobileTitle";
                        setEditingKey(pendingMobileRename.current);
                        pendingMobileRename.current = null;
                      }
                    }}
                  >
                    {mobileTopicMenu.open && <>
                      {renameKey && menuAction(Pencil, t("chat.rename"), () => { pendingMobileRename.current = renameKey; })}
                      {threadActions.sessionInfo && menuAction(CalendarClock, t("thread.header.sessionInfo"), openThreadAction("nanobot:open-session-info"))}
                      {archiveActive && menuAction(activeSession?.archived ? ArchiveRestore : ArchiveIcon,
                        t(activeSession?.archived ? "chat.unarchive" : "workspace.navigation.archiveSession"), archiveActive)}
                      {closeTemporary && menuAction(X, closeLabel, closeTemporary)}
                      {hasMobileTopicActions && hasMobileTopicTargets && <DropdownMenuSeparator />}
                      {mobileNewTopicItem}
                      {hasSwitchTarget && <>
                        <DropdownMenuLabel className={menuSectionLabelClass}>
                          {t("workspace.navigation.switchSession")}
                        </DropdownMenuLabel>
                        {otherTemporarySessions.map(chat => sessionMenuItem({ kind: "temporary", chat }))}
                        {otherTemporarySessions.length > 0 && otherSessions.length > 0 && <DropdownMenuSeparator />}
                        {otherSessions.map(pane => sessionMenuItem({ kind: "session", pane }))}
                      </>}
                      {!hasMobileTopicActions && !hasMobileTopicTargets && (
                        <DropdownMenuItem onSelect={projectButton.onClick}>
                          <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />
                          <span className="min-w-0 flex-1 truncate">
                            {activeSession ? activeSession.project.name : surfaces.overview.label}
                          </span>
                        </DropdownMenuItem>
                      )}
                    </>}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {isCompactSplitChat && <DropdownMenu {...compactMenu} modal={false}>
                <DropdownMenuTrigger asChild>
                  <button type="button" data-testid="topbar-compact-pane-switcher"
                    aria-label={t("workbench.switchPane", {
                      defaultValue: "Switch split pane ({{current}} of {{total}})",
                      current: paneNumber,
                      total: activeGroupPanes.length,
                    })}
                    className="host-no-drag inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-foreground/[0.06] ps-2 pe-2.5 text-ui-micro tabular-nums text-foreground/85 transition-colors hover:bg-foreground/[0.1] dark:bg-white/[0.09]"
                  >
                    <Columns2 className="h-3 w-3 shrink-0" aria-hidden />
                    <RollingNumber value={`${paneNumber}/${activeGroupPanes.length}`} numericValue={paneNumber} />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" sideOffset={8} className="w-60">
                  {activeGroupPanes.map(pane => sessionMenuItem({ kind: "pane", pane }))}
                </DropdownMenuContent>
              </DropdownMenu>}
              {closeTemporary && <button type="button" data-testid="topbar-mobile-close-temporary"
                aria-label={closeLabel} onClick={closeTemporary}
                className="host-no-drag touch-target-hit inline-flex h-7 w-7 [@media(pointer:coarse)]:h-8 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>}
            </div>
          )}

          {currentSurface && <nav aria-label={t("workspace.navigation.breadcrumb")}
            className="flex min-w-0 items-center gap-0.5 text-ui leading-[1.25]"
          >
            <BreadcrumbMenu {...rootMenu} label={t("workspace.navigation.switchView")} alignToCapsule={false} className="zen-no-scrollbar w-48">
              {rootMenu.open && <>
                {props.onBackToChat && surfaceItem("chat")}
                {surfaceItem("overview")}
                {surfaceItem("apps")}
                {surfaceItem("skills")}
                {surfaceItem("channels")}
                {surfaceItem("automations")}
                {(hostPicker || view === "remote") && surfaceItem("remote")}
                {surfaceItem("settings")}
              </>}
            </BreadcrumbMenu>
            <span className="truncate ps-0.5 font-medium text-foreground/90">{surfaces[currentSurface].label}</span>
          </nav>}

          {hasChatBreadcrumb && (
            <div className={cn("hidden min-w-0 flex-1 items-center gap-0.5 text-ui leading-normal md:flex", !editing && "overflow-x-clip overflow-y-visible")}>
              {activeSession ? (
                <>
                  <button type="button" {...projectButton}
                    className="host-no-drag inline-flex h-7 max-w-[8rem] shrink-0 items-center truncate rounded-sm px-0.5 font-medium text-muted-foreground/80 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:max-w-[11rem]"
                  >
                    <span className="truncate">{activeSession.project.name}</span>
                  </button>
                  {projectsMenu}
                  {isSplitChat ? editor || (
                    <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-clip overflow-y-visible ps-0.5">
                      {visiblePanes.map(sessionTitle)}
                    </div>
                  ) : !showSessionDetail && (
                    <div className="flex min-w-0 flex-1 items-center gap-2 ps-0.5">
                      <MutedHandleBadge handle={activeSession.session.handle} />
                      <span className="truncate font-medium text-foreground/90">{activeSession.title}</span>
                    </div>
                  )}
                  {isSplitChat && switcher}
                </>
              ) : (
                <>
                  <span className="min-w-0 truncate ps-0.5 font-medium text-foreground/90">{activeTemporaryTitle}</span>
                  {switcher}
                  {closeTemporary && <button type="button" className={breadcrumbArrowClass}
                    aria-label={closeLabel} onClick={closeTemporary}><X className="h-3.5 w-3.5" /></button>}
                </>
              )}
            </div>
          )}
        </div>

        {showBackToChat && (
          <button
            ref={backCapsuleRef}
            type="button"
            data-testid="topbar-back-to-chat"
            onClick={props.onBackToChat}
            aria-label={surfaces.chat.label}
            className="group liquid-glass-capsule host-no-drag pointer-events-auto inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full text-ui font-medium leading-[1.25] text-foreground/85 transition-[color,transform] duration-150 hover:text-foreground motion-safe:active:scale-[0.97] motion-reduce:transition-none max-sm:w-9 max-sm:px-0 sm:ps-2.5 sm:pe-3.5"
          >
            <ArrowLeft className="h-3.5 w-3.5 shrink-0 transition-transform duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none rtl:rotate-180 sm:motion-safe:group-hover:-translate-x-0.5 sm:motion-safe:rtl:group-hover:translate-x-0.5" aria-hidden />
            <span className="hidden sm:inline">{surfaces.chat.label}</span>
          </button>
        )}

        {showSessionDetail && activeSession && (
          <div
            ref={detailCapsuleRef}
            data-edit-title={editing ? activeSession.title : undefined}
            className={cn(
              "session-crumb-detail liquid-glass-capsule host-no-drag pointer-events-auto hidden h-9 min-w-0 items-center gap-2 rounded-full ps-2.5 text-ui leading-normal md:inline-flex",
              !editing && hasSwitchTarget ? "pe-2" : "pe-3.5",
              editing ? "min-w-[14rem] max-w-[min(24rem,calc(50vw-9rem))]" : "max-w-[min(19rem,max(10rem,calc(50vw-11rem)))]",
            )}
          >
            <MutedHandleBadge handle={activeSession.session.handle} />
            {editor || <span className="inline-flex min-w-0 items-center gap-0.5">
              {sessionTitle(activeSession)}
              {parentProvenance && (
                <HoverHint content={t("thread.subagents.fromParent", { parent: parentProvenance.label })} side="bottom">
                  <button
                    type="button"
                    data-testid="topbar-subagent-parent"
                    disabled={!parentProvenance.navigable}
                    aria-label={t("thread.subagents.fromParent", { parent: parentProvenance.label })}
                    onClick={parentProvenance.navigable ? () => onSelectSession(parentProvenance.key) : undefined}
                    className={cn(
                      "ms-1 inline-flex h-6 max-w-[7.5rem] shrink-0 items-center gap-1 rounded-full px-2 text-ui-micro text-muted-foreground",
                      parentProvenance.navigable
                        ? "host-no-drag bg-foreground/[0.045] transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-white/[0.06] dark:hover:bg-white/[0.11]"
                        : "cursor-default bg-foreground/[0.035] text-muted-foreground/75 dark:bg-white/[0.04]",
                    )}
                  >
                    <CornerDownRight className="h-3 w-3 shrink-0 rtl:-scale-x-100" aria-hidden />
                    <span className="truncate">{parentProvenance.label}</span>
                  </button>
                </HoverHint>
              )}
              {switcher}
            </span>}
          </div>
        )}
      </div>

      <div className="pointer-events-auto flex h-9 shrink-0 items-center gap-2">
        <ActiveDialoguesPanel items={props.activeDialogues} mobile={mobile}
          allowAutoPin={inChat && !onUnifiedHero && !isSplitChat}
          activeKey={inChat ? (activeKey ?? activeTemporaryKey ?? null) : null}
          visibleKeys={inChat ? visibleSessionKeys : undefined}
          onSelectSession={onSelectSession}
          onTogglePinTopic={props.onTogglePinActiveDialogue}
          getArchiveAction={({ key, reason }) => {
            // The activity feed can report a running turn before the catalog catches up.
            const topic = intelligence.byKey.get(key);
            if (!topic || !canArchive(topic) || reason === "running" || reason === "recovery") return;
            return () => props.onArchiveSession(key, true);
          }}
          onOpenOverview={view === "overview" ? undefined : surfaces.overview.onSelect} />

        <div
          ref={rightCapsuleRef}
          data-testid="topbar-right-capsule"
          className="liquid-glass-capsule host-no-drag flex h-9 shrink-0 items-center gap-0.5 rounded-full px-1 max-md:min-w-9 max-md:justify-center max-md:gap-0 max-md:px-0.5"
        >
          <div className="flex h-7 shrink-0 items-center gap-0.5 [&:not(:has(button))]:hidden">
            {overlayTopBar && <div
              ref={setThreadActionsHost}
              data-testid="topbar-thread-actions"
              className="host-no-drag flex h-7 shrink-0 items-center gap-0.5 empty:hidden [&_button]:inline-flex [&_button]:h-7 [&_button]:w-7 [&_button]:items-center [&_button]:justify-center [&_button]:rounded-full [&_button]:p-0 [&_button]:text-muted-foreground/80 [&_button:hover]:bg-foreground/[0.06] [&_button:hover]:text-foreground dark:[&_button:hover]:bg-white/[0.09] [&_svg]:h-4 [&_svg]:w-4 max-md:[&_[data-prompt-navigator-trigger]]:hidden max-md:[&_[data-session-info-trigger]]:hidden"
            />}
            <span aria-hidden className="mx-1 hidden h-3.5 w-px shrink-0 bg-border/80 md:inline-block" />
          </div>

          <div className={cn(
            "flex h-7 items-center gap-0.5 transition-opacity duration-200",
            inChat && "media-hover:opacity-75 hover:opacity-100 focus-within:opacity-100 group-hover/topbar:opacity-100",
          )}>
            {newChat.button}
            {search.button}
            {props.availableUpdate && props.onOpenUpdates && (
              <UpdateNotice {...props.availableUpdate} onOpen={props.onOpenUpdates} collapsed placement="topbar" />
            )}
            <LazyHostSwitcher
              collapsed
              menuSide="bottom"
              className="!min-h-0 !min-w-0 [@media(pointer:coarse)]:md:!min-w-11 hidden h-7 w-7 rounded-full p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.09] md:inline-flex [&_span[aria-hidden]]:ring-background [&_svg]:h-4 [&_svg]:w-4"
            />
            <DropdownMenu open={globalMenuOpen} onOpenChange={changeGlobalMenu}>
              <HoverHint content={t("common.more")} side="bottom" enabled={!globalMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    ref={globalMenuButton}
                    data-testid="topbar-global-menu"
                    aria-label={t("common.more")}
                    onPointerEnter={props.onSettingsIntent}
                    onFocus={props.onSettingsIntent}
                    className={cn(
                      "icon-action host-no-drag relative inline-flex h-8 w-8 items-center justify-center rounded-full transition-colors media-hover:hover:bg-foreground/[0.06] hover:text-foreground aria-expanded:[&:not(:active)]:bg-transparent media-hover:aria-expanded:[&:not(:active)]:bg-foreground/[0.06] aria-expanded:text-foreground dark:media-hover:hover:bg-white/[0.09] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 md:h-7 md:w-7",
                      hasGlobalMenuSurface ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    <MoreHorizontal className="h-4 w-4" aria-hidden />
                    {hasGlobalMenuSurface && <span aria-hidden className="absolute end-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-foreground/75" />}
                  </button>
                </DropdownMenuTrigger>
              </HoverHint>
              <GlobalMenuContent mobile={mobile} onCloseAutoFocus={event => {
                // Open from the menu's close lifecycle so the navigator captures More, not a departing item.
                if (pendingPromptNavigator.current) {
                  pendingPromptNavigator.current = false;
                  window.dispatchEvent(new CustomEvent("nanobot:open-prompt-navigator"));
                }
                if (pendingShortcuts.current) {
                  pendingShortcuts.current = false;
                  props.onOpenShortcuts?.();
                }
                if (pendingMenuRename.current) {
                  event.preventDefault();
                  renameReturnFocusRef.current = "globalMenu";
                  setEditingKey(pendingMenuRename.current);
                  pendingMenuRename.current = null;
                }
              }}>
                {mobile ? (
                  <>
                    {hasMobileOverflowTopicItems && (
                      <>
                        <DropdownMenuLabel className={menuSectionLabelClass}>
                          {t("shortcuts.topic")}
                        </DropdownMenuLabel>
                        {newChat.item}
                        {threadActions.promptNavigator && menuAction(PromptNavigationIcon, t("thread.promptNavigator.open"), () => { pendingPromptNavigator.current = true; })}
                        {threadActions.sessionInfo && menuAction(CalendarClock, t("thread.header.sessionInfo"), openThreadAction("nanobot:open-session-info"))}
                        {renameKey && menuAction(Pencil, t("chat.rename"), () => { pendingMenuRename.current = renameKey; })}
                        {closeTemporary && menuAction(X, closeLabel, closeTemporary)}
                        {archiveActive && menuAction(activeSession?.archived ? ArchiveRestore : ArchiveIcon,
                          t(activeSession?.archived ? "chat.unarchive" : "workspace.navigation.archiveSession"), archiveActive)}
                        <DropdownMenuSeparator />
                      </>
                    )}
                    <DropdownMenuLabel className={menuSectionLabelClass}>
                      {t("shortcuts.navigation")}
                    </DropdownMenuLabel>
                    {search.item}
                    {surfaceItem("channels", "global")}
                    {surfaceItem("apps", "global")}
                    {surfaceItem("skills", "global")}
                    {surfaceItem("automations", "global")}
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className={menuSectionLabelClass}>
                      {t("settings.nav.runtime")}
                    </DropdownMenuLabel>
                    {surfaceItem("settings", "global")}
                    {shortcutsItem}
                    <LazyHostSwitcherMenuItem onOpenSheet={() => hostSheet.onOpenChange(true)} />
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={props.onToggleTheme}>
                      <ThemeToggleIcon theme={props.theme} className="h-4 w-4" />
                      <span className="min-w-0 flex-1 truncate">
                        {t(props.theme === "dark" ? "workspace.navigation.lightMode" : "workspace.navigation.darkMode")}
                      </span>
                    </DropdownMenuItem>
                  </>
                ) : (
                  <>
                    {inChat && archiveActive && menuAction(activeSession?.archived ? ArchiveRestore : ArchiveIcon,
                      t(activeSession?.archived ? "chat.unarchive" : "workspace.navigation.archiveSession"), archiveActive,
                      activeSession?.archived ? undefined : "archive")}
                    {inChat && archiveActive && <DropdownMenuSeparator />}
                    {surfaceItem("channels", "global")}
                    {surfaceItem("apps", "global")}
                    {surfaceItem("skills", "global")}
                    {surfaceItem("automations", "global")}
                    <DropdownMenuSeparator />
                    {shortcutsItem}
                    {surfaceItem("settings", "global")}
                    <LazyHostSwitcherMenuItem onOpenSheet={() => hostSheet.onOpenChange(true)} />
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={props.onToggleTheme}>
                      <ThemeToggleIcon theme={props.theme} className="h-4 w-4" />
                      <span className="min-w-0 flex-1 truncate">
                        {t(props.theme === "dark" ? "workspace.navigation.lightMode" : "workspace.navigation.darkMode")}
                      </span>
                    </DropdownMenuItem>
                  </>
                )}
              </GlobalMenuContent>
            </DropdownMenu>
            <LazyHostSwitcherSheet {...hostSheet} />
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
      <span className="shrink-0 text-ui-micro text-muted-foreground/80">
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
      {(!mobile || !showLanguages) && children}
      {mobile ? (
        <>
          <DropdownMenuItem ref={languageToggle} onSelect={event => {
            event.preventDefault();
            setShowLanguages(!showLanguages);
          }}>
            {showLanguages ? (
              <><ArrowLeft className="rtl:rotate-180" aria-hidden />{t("common.back")}</>
            ) : (
              <>{languageLabel}<ChevronRight className="text-muted-foreground/50 rtl:rotate-180" aria-hidden /></>
            )}
          </DropdownMenuItem>
          {showLanguages && <><DropdownMenuSeparator />{languages}</>}
        </>
      ) : (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{languageLabel}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-[min(var(--radix-dropdown-menu-content-available-height),20rem)] w-44">
            {languages}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
    </DropdownMenuContent>
  );
}
