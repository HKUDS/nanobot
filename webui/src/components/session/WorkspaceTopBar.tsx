import { useMemo, useState } from "react";
import {
  ArrowUpCircle,
  Check,
  MoreHorizontal,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  AppsIcon,
  ArchiveIcon,
  AutomationsIcon,
  ComposeIcon,
  SearchIcon,
  SettingsIcon,
} from "@/components/icons/product-icons";
import { ThemeToggleIcon } from "@/components/icons/ThemeToggleIcon";
import { HostSwitcher } from "@/components/remote/HostSwitcher";
import {
  LiveElapsedBadge,
  MutedHandleBadge,
  SessionStatusDot,
  useLiveClock,
} from "@/components/session/SessionVisuals";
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
  formatCompactRelativeTime,
  type DecoupledWorkbenchGroup,
  type EnrichedSession,
  type SessionIntelligenceSnapshot,
} from "@/lib/session-intelligence";
import { deriveTitle } from "@/lib/format";
import { sidebarShortcutAria, sidebarShortcutLabel } from "@/lib/sidebar-shortcuts";
import type { UpdateMethod } from "@/lib/api";
import type { ChatSummary } from "@/lib/types";
import type { ShellView } from "@/shell-route";
import { cn } from "@/lib/utils";

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform = navigator.platform || "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** Centroid-locked right chevron: vertices (10,6)-(16,12)-(10,18) have centroid at exact (12,12) so 90° rotation never wobbles. */
function BreadcrumbChevron({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M10 6L16 12L10 18" />
    </svg>
  );
}

export interface WorkspaceTopBarProps {
  view: ShellView;
  intelligence: SessionIntelligenceSnapshot;
  temporarySessions?: ChatSummary[];
  activeSession: EnrichedSession | null;
  activeTemporaryTitle: string | null;
  activeWorkbenchGroup: DecoupledWorkbenchGroup | null;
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
  onNewChat: () => void;
  onDoneSession: (key: string) => void;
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
  temporarySessions = [],
  activeSession,
  activeTemporaryTitle,
  activeWorkbenchGroup,
  theme,
  hostChromeInset = false,
  availableUpdate,
  onOpenOverview,
  onSelectSession,
  onCloseTemporaryChat,
  onNewChat,
  onDoneSession,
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
  const { t, i18n } = useTranslation();
  const isZh = Boolean(i18n.resolvedLanguage?.startsWith("zh"));
  const apple = isApplePlatform();
  const [pulseOpen, setPulseOpen] = useState(false);
  const [rootMenuOpen, setRootMenuOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);

  const inChat = view === "chat";
  const isSplitChat = inChat && Boolean(activeWorkbenchGroup && activeWorkbenchGroup.panes.length > 1);
  const activeKey = activeSession?.session.key ?? null;

  const backgroundAttention = useMemo(() => {
    if (!inChat) return intelligence.attention;
    const visibleKeys = new Set<string>();
    if (activeKey) visibleKeys.add(activeKey);
    if (activeWorkbenchGroup) {
      for (const pane of activeWorkbenchGroup.panes) {
        visibleKeys.add(pane.session.key);
      }
    }
    return intelligence.attention.filter((item) => !visibleKeys.has(item.session.key));
  }, [activeKey, activeWorkbenchGroup, inChat, intelligence.attention]);

  const runningCount = backgroundAttention.filter((item) => item.attention === "running").length;
  const recoveryCount = backgroundAttention.filter((item) => item.attention === "recovery").length;
  const updatedCount = backgroundAttention.filter((item) => item.attention === "updated").length;
  const attentionCount = backgroundAttention.length;
  const nowMs = useLiveClock(runningCount > 0 && pulseOpen, 1000);

  const canMarkActiveDone = Boolean(
    view === "chat"
    && activeSession
    && !activeSession.archived
    && activeSession.session.projectLocked !== false,
  );

  const homeHintLabel = isZh ? "主页" : "Home";
  const themeToggleLabel = theme === "dark"
    ? (isZh ? "切换浅色模式" : "Switch to light mode")
    : (isZh ? "切换深色模式" : "Switch to dark mode");

  const currentProjectSessions = useMemo(() => {
    if (!activeSession) return intelligence.open;
    const match = intelligence.projects.find((group) => group.project.id === activeSession.project.id);
    return match ? match.openSessions : intelligence.open;
  }, [activeSession, intelligence.open, intelligence.projects]);

  const switcherContent = (
    <DropdownMenuContent
      align="start"
      sideOffset={8}
      data-testid="topbar-session-switcher-popover"
      className="w-[17rem] max-h-[min(var(--radix-dropdown-menu-content-available-height),20rem)]"
    >
      {temporarySessions.length > 0 ? (
        <>
          {temporarySessions.map((session) => {
            const label = session.title?.trim() || deriveTitle(session.preview, t("chat.temporaryChat", { defaultValue: "Temporary chat" }));
            return (
              <DropdownMenuItem
                key={session.key}
                onSelect={() => onSelectSession(session.key)}
                className="justify-between gap-2"
              >
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500/75" aria-hidden />
                  <span className="truncate">{label}</span>
                </span>
                {onCloseTemporaryChat ? (
                  <button
                    type="button"
                    aria-label={t("chat.temporary.closeAction", { title: label, defaultValue: `Close temporary chat: ${label}` })}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      onCloseTemporaryChat(session.key);
                    }}
                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground/55 hover:bg-foreground/[0.06] hover:text-foreground"
                  >
                    <X className="h-3 w-3" aria-hidden />
                  </button>
                ) : null}
              </DropdownMenuItem>
            );
          })}
          {currentProjectSessions.length > 0 ? <DropdownMenuSeparator /> : null}
        </>
      ) : null}

      {currentProjectSessions.slice(0, 20).map((item) => {
        const isCurrent = item.session.key === activeKey;
        return (
          <DropdownMenuItem
            key={item.session.key}
            onSelect={() => onSelectSession(item.session.key)}
            className={cn(isCurrent && "font-medium text-foreground")}
          >
            <span className="min-w-0 flex-1 truncate">{item.title}</span>
            {item.attention !== "idle" ? (
              <SessionStatusDot state={item.attention} size="sm" />
            ) : null}
            {isCurrent ? <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden /> : null}
          </DropdownMenuItem>
        );
      })}
    </DropdownMenuContent>
  );

  // Calm single-line summary for the pulse whisper button
  const pulseSummary = (() => {
    const parts: string[] = [];
    if (runningCount > 0) parts.push(isZh ? `${runningCount} 运行` : `${runningCount} running`);
    if (recoveryCount > 0) parts.push(isZh ? `${recoveryCount} 待确认` : `${recoveryCount} waiting`);
    if (updatedCount > 0) parts.push(isZh ? `${updatedCount} 新结果` : `${updatedCount} ready`);
    return parts.join("  ");
  })();

  const primaryPulseState = recoveryCount > 0
    ? "recovery"
    : runningCount > 0
      ? "running"
      : updatedCount > 0
        ? "updated"
        : "idle";

  const projectsMenuContent = (
    <DropdownMenuContent align="start" sideOffset={8} className="zen-no-scrollbar w-56">
      <DropdownMenuItem
        onSelect={() => onOpenOverview(null)}
        className="rounded-[9px] py-1.5 text-foreground/70 focus:text-foreground"
      >
        <span className="truncate">{isZh ? "全部" : "All"}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      {intelligence.projects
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
                {group.openSessions.slice(0, 20).map((item) => {
                  const isCurrentSession = item.session.key === activeKey;
                  return (
                    <DropdownMenuItem
                      key={item.session.key}
                      onSelect={() => onSelectSession(item.session.key)}
                      className={cn(
                        "gap-2 rounded-[9px] py-1.5",
                        isCurrentSession ? "font-medium text-foreground" : "text-foreground/70 focus:text-foreground",
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate">{item.title}</span>
                      {item.attention !== "idle" ? (
                        <SessionStatusDot state={item.attention} size="sm" />
                      ) : null}
                      {isCurrentSession ? <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden /> : null}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        })}
    </DropdownMenuContent>
  );

  const surfacesMenuContent = (
    <DropdownMenuContent align="start" sideOffset={8} className="zen-no-scrollbar w-44">
      {(
        [
          { id: "overview" as const, label: homeHintLabel, onClick: () => onOpenOverview(null) },
          { id: "apps" as const, label: t("sidebar.apps"), onClick: onOpenApps },
          { id: "automations" as const, label: t("sidebar.automations", { defaultValue: "Automations" }), onClick: onOpenAutomations },
          { id: "settings" as const, label: t("sidebar.settings"), onClick: onOpenSettings },
        ]
      ).map((item) => {
        const isCurrent = view === item.id;
        return (
          <DropdownMenuItem
            key={item.id}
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

  const breadcrumbArrowClass = "host-no-drag group/crumb inline-flex h-6 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground/45 transition-colors duration-150 hover:text-foreground/85 data-[state=open]:text-foreground focus-visible:outline-none";
  const breadcrumbArrowWrapClass = "inline-flex h-3.5 w-3.5 origin-center items-center justify-center transition-transform duration-150 ease-out group-data-[state=open]/crumb:rotate-90";

  return (
    <header
      data-testid="workspace-top-bar"
      data-workspace-topbar=""
      data-theme-surface
      className={cn(
        "group/topbar relative z-30 -mb-3 flex h-12 shrink-0 items-center justify-between gap-2 bg-gradient-to-b to-transparent px-3 pb-2 transition-colors sm:gap-3 sm:px-4",
        view === "settings"
          ? "from-settings-canvas from-70% via-settings-canvas/85 via-85%"
          : "from-background from-70% via-background/85 via-85%",
        hostChromeInset && "host-drag-region pl-[4.75rem]",
      )}
    >
      {/* Center: Widescreen Goal Island portal slot (avoids taking vertical space in conversation shell) */}
      <div
        ref={onGoalHostChange}
        data-testid="topbar-goal-slot"
        className="host-no-drag thread-header-container pointer-events-none absolute inset-x-0 top-0 z-10 hidden h-10 md:block"
      />

      {/* Left: Cat Mark + Interactive Arrow Breadcrumb */}
      <div className="flex min-w-0 flex-1 items-center gap-0.5">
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
            className="host-no-drag inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-transform duration-150 hover:scale-[1.04] active:scale-[0.96] focus-visible:outline-none"
          >
            <span className="relative h-[25px] w-[25px] shrink-0">
              <img
                src="/brand/nanobot_mark.svg"
                alt=""
                className="h-[25px] w-[25px] select-none object-contain dark:opacity-0"
                draggable={false}
              />
              <img
                src="/brand/nanobot_mark_night.svg"
                alt=""
                className="absolute inset-0 h-[25px] w-[25px] select-none object-contain opacity-0 dark:opacity-100"
                draggable={false}
              />
            </span>
          </button>
        </HoverHint>

        {/* Compact mobile session title when in chat (< md) */}
        {inChat && (activeSession || activeTemporaryTitle) ? (
          <div className="flex min-w-0 flex-1 items-center gap-0.5 text-[13px] md:hidden">
            <BreadcrumbChevron className="h-3.5 w-3.5 shrink-0 text-muted-foreground/45" />
            <button
              type="button"
              onClick={() => onOpenOverview(activeSession?.project.id ?? null)}
              className="host-no-drag inline-flex min-w-0 items-center py-0.5 font-medium text-foreground/85 transition-colors hover:text-foreground"
            >
              <span className="truncate">
                {activeSession ? activeSession.title : activeTemporaryTitle}
              </span>
            </button>
          </div>
        ) : null}

        {/* Interactive breadcrumb for Settings / Apps / Automations */}
        {(view === "settings" || view === "apps" || view === "automations") ? (
          <nav
            aria-label={isZh ? "导航路径" : "Breadcrumb"}
            className="flex min-w-0 translate-y-[1px] items-center gap-0.5 text-[13px] leading-none"
          >
            <DropdownMenu modal={false} open={rootMenuOpen} onOpenChange={setRootMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={isZh ? "切换页面" : "Switch view"}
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
              {view === "settings"
                ? t("sidebar.settings")
                : view === "apps"
                  ? t("sidebar.apps")
                  : t("sidebar.automations", { defaultValue: "Automations" })}
            </span>
          </nav>
        ) : null}

        {/* Interactive breadcrumb in Chat (desktop) */}
        {inChat && (activeSession || activeTemporaryTitle) ? (
          <nav
            aria-label={isZh ? "导航路径" : "Breadcrumb"}
            className="hidden min-w-0 flex-1 translate-y-[1px] items-center gap-0.5 overflow-hidden text-[13px] leading-none md:flex"
          >
            {activeSession ? (
              <>
                <DropdownMenu modal={false} open={rootMenuOpen} onOpenChange={setRootMenuOpen}>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={isZh ? "切换项目" : "Switch project"}
                      className={breadcrumbArrowClass}
                    >
                      <span className={breadcrumbArrowWrapClass}>
                        <BreadcrumbChevron className="h-3.5 w-3.5" />
                      </span>
                    </button>
                  </DropdownMenuTrigger>
                  {projectsMenuContent}
                </DropdownMenu>

                <button
                  type="button"
                  onClick={() => onOpenOverview(activeSession.project.id)}
                  className="host-no-drag inline-flex h-7 max-w-[8rem] shrink-0 items-center truncate px-0.5 text-muted-foreground/80 transition-colors hover:text-foreground focus-visible:outline-none xl:max-w-[11rem]"
                >
                  <span className="truncate">{activeSession.project.name}</span>
                </button>

                <DropdownMenu modal={false} open={switcherOpen} onOpenChange={setSwitcherOpen}>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      data-testid="topbar-session-switcher"
                      aria-label={isZh ? "切换会话" : "Switch session"}
                      className={breadcrumbArrowClass}
                    >
                      <span className={breadcrumbArrowWrapClass}>
                        <BreadcrumbChevron className="h-3.5 w-3.5" />
                      </span>
                    </button>
                  </DropdownMenuTrigger>
                  {switcherContent}
                </DropdownMenu>

                {activeWorkbenchGroup && activeWorkbenchGroup.panes.length > 1 ? (
                  <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden pl-0.5">
                    {activeWorkbenchGroup.panes.map((pane) => {
                      const paneActive = pane.session.key === activeSession.session.key;
                      return (
                        <span key={pane.session.key} className="inline-flex min-w-0 shrink items-center">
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
                        </span>
                      );
                    })}
                  </div>
                ) : (
                  <div className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden pl-0.5">
                    <span className="min-w-0 truncate font-medium text-foreground/90">
                      {activeSession.title}
                    </span>
                    <MutedHandleBadge handle={activeSession.session.handle} className="hidden lg:inline" />
                  </div>
                )}
              </>
            ) : (
              <>
                <DropdownMenu modal={false} open={switcherOpen} onOpenChange={setSwitcherOpen}>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      data-testid="topbar-session-switcher"
                      aria-label={isZh ? "切换会话" : "Switch session"}
                      className={breadcrumbArrowClass}
                    >
                      <span className={breadcrumbArrowWrapClass}>
                        <BreadcrumbChevron className="h-3.5 w-3.5" />
                      </span>
                    </button>
                  </DropdownMenuTrigger>
                  {switcherContent}
                </DropdownMenu>
                <span className="min-w-0 truncate pl-0.5 font-medium text-foreground/90">
                  {activeTemporaryTitle}
                </span>
              </>
            )}
          </nav>
        ) : null}
      </div>

      {/* Right: Quiet background activity button (only for OTHER running/waiting sessions, static & non-distracting) */}
      <div className="flex h-7 shrink-0 items-center gap-0.5">
        {view !== "overview" && attentionCount > 0 ? (
        <DropdownMenu modal={false} open={pulseOpen} onOpenChange={setPulseOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-testid="live-pulse-trigger"
              aria-label={pulseSummary}
              className="host-no-drag mr-0.5 inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] font-normal leading-none text-muted-foreground/80 transition-colors duration-150 hover:bg-foreground/[0.05] hover:text-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground sm:mr-1"
            >
              <span
                aria-hidden
                className={cn(
                  "h-1.5 w-1.5 shrink-0 rounded-full",
                  primaryPulseState === "recovery"
                    ? "bg-amber-500 dark:bg-amber-400"
                    : primaryPulseState === "updated"
                      ? "bg-[#d97742]/85 dark:bg-[#ea8c55]/85"
                      : "bg-foreground/45 dark:bg-foreground/50",
                )}
              />
              <span className={cn("tabular-nums", isSplitChat ? "xl:hidden" : "sm:hidden")}>
                {attentionCount}
              </span>
              <span
                className={cn(
                  "hidden max-w-[14rem] truncate tabular-nums",
                  isSplitChat ? "xl:inline" : "sm:inline",
                )}
              >
                {pulseSummary}
              </span>
            </button>
          </DropdownMenuTrigger>

          <DropdownMenuContent
            align="end"
            sideOffset={8}
            className="w-[17rem] max-h-[min(var(--radix-dropdown-menu-content-available-height),20rem)]"
          >
            {backgroundAttention.map((item) => {
              return (
                <DropdownMenuItem
                  key={item.session.key}
                  onSelect={() => onSelectSession(item.session.key)}
                  className="justify-between gap-2"
                >
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                  {item.attention === "running" ? (
                    <LiveElapsedBadge
                      startedAtSec={item.session.runStartedAt}
                      nowMs={nowMs}
                      className="text-[11.5px]"
                    />
                  ) : item.attention === "recovery" ? (
                    <span className="shrink-0 text-[11.5px] font-medium text-amber-600/90 dark:text-amber-400/90">
                      {isZh ? "待确认" : "Waiting"}
                    </span>
                  ) : (
                    <span className="shrink-0 text-[11.5px] tabular-nums text-muted-foreground/60">
                      {formatCompactRelativeTime(item.updatedMs, i18n.resolvedLanguage, nowMs)}
                    </span>
                  )}
                </DropdownMenuItem>
              );
            })}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onOpenOverview(null)}>
              <span className="truncate">{isZh ? "查看全部" : "View all"}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        ) : null}

        {/* Active thread actions (Session automations, prompt search, pane layout, add pane, archive) */}
        <div className="flex h-7 shrink-0 items-center gap-0.5">
          <div
            ref={onThreadActionsHostChange}
            data-testid="topbar-thread-actions"
            className="host-no-drag flex h-7 shrink-0 items-center gap-0.5 empty:hidden [&_button]:inline-flex [&_button]:h-7 [&_button]:w-7 [&_button]:items-center [&_button]:justify-center [&_button]:rounded-lg [&_button]:p-0 [&_button]:text-muted-foreground/80 [&_button:hover]:bg-foreground/[0.05] [&_button:hover]:text-foreground [&_svg]:h-[15.5px] [&_svg]:w-[15.5px] [&_svg]:stroke-[1.75]"
          />

          {canMarkActiveDone && activeSession ? (
            <HoverHint content={isZh ? "归档会话" : "Archive session"} side="bottom">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="topbar-done-button"
                aria-label={isZh ? "归档会话" : "Archive session"}
                onClick={() => onDoneSession(activeSession.session.key)}
                className="host-no-drag hidden h-7 w-7 rounded-lg p-0 text-muted-foreground/80 transition-colors hover:bg-foreground/[0.05] hover:text-foreground sm:inline-flex"
              >
                <ArchiveIcon className="h-[15px] w-[15px]" />
              </Button>
            </HoverHint>
          ) : null}
        </div>

        {/* Quiet utility controls — gently recessed during active reading/chat on hover-capable devices */}
        <div
          className={cn(
            "flex h-7 items-center gap-0.5 transition-opacity duration-200",
            inChat && "sm:ml-2 media-hover:opacity-60 hover:opacity-100 focus-within:opacity-100 group-hover/topbar:opacity-100",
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
                "host-no-drag h-7 w-7 rounded-lg p-0 text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
                inChat && "hidden sm:inline-flex",
              )}
            >
              <ComposeIcon className="h-[14px] w-[14px]" />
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
              className="host-no-drag h-7 w-7 rounded-lg p-0 text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground"
            >
              <SearchIcon className="h-[15.5px] w-[15.5px]" />
            </Button>
          </HoverHint>

          {availableUpdate && onOpenUpdates ? (
            <HoverHint
              content={t("update.available", {
                version: availableUpdate.version,
                defaultValue: `Update ${availableUpdate.version}`,
              })}
              side="bottom"
            >
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("update.available", {
                  version: availableUpdate.version,
                  defaultValue: `Update ${availableUpdate.version}`,
                })}
                onClick={availableUpdate.onRequestUpdate ?? onOpenUpdates}
                className="host-no-drag h-7 w-7 rounded-lg p-0 text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400"
              >
                <ArrowUpCircle className="h-4 w-4" aria-hidden />
              </Button>
            </HoverHint>
          ) : null}

          <HostSwitcher
            collapsed
            menuSide="bottom"
            className="!min-h-0 !min-w-0 h-7 w-7 rounded-lg p-0 text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground [&_span[aria-hidden]]:ring-background [&_svg]:h-[15.5px] [&_svg]:w-[15.5px] [&_svg]:stroke-[1.75]"
          />

          {/* Mobile (< sm) overflow menu so Chat actions + Apps, Automations, Settings & Theme stay uncluttered */}
          <div className="flex items-center sm:hidden">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  data-testid="topbar-mobile-menu"
                  aria-label={isZh ? "更多" : "More"}
                  className="host-no-drag inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground data-[state=open]:bg-foreground/[0.08] data-[state=open]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 dark:data-[state=open]:bg-white/[0.10]"
                >
                  <MoreHorizontal className="h-4 w-4" aria-hidden />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                {inChat ? (
                  <>
                    <DropdownMenuItem onSelect={onNewChat}>
                      <ComposeIcon className="h-3.5 w-3.5" />
                      {t("sidebar.newChat")}
                    </DropdownMenuItem>
                    {canMarkActiveDone && activeSession ? (
                      <DropdownMenuItem onSelect={() => onDoneSession(activeSession.session.key)}>
                        <ArchiveIcon className="h-3.5 w-3.5" />
                        {isZh ? "归档会话" : "Archive session"}
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuSeparator />
                  </>
                ) : null}
                <DropdownMenuItem onSelect={onOpenApps}>
                  <AppsIcon className="h-3.5 w-3.5" />
                  {t("sidebar.apps")}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onOpenAutomations}>
                  <AutomationsIcon className="h-3.5 w-3.5" />
                  {t("sidebar.automations", { defaultValue: "Automations" })}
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
          </div>

          <div className="hidden h-7 items-center gap-0.5 sm:flex">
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
                  "host-no-drag h-7 w-7 rounded-lg p-0",
                  view === "apps"
                    ? "bg-foreground/[0.07] text-foreground dark:bg-white/[0.10]"
                    : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
                )}
              >
                <AppsIcon className="h-[14.5px] w-[14.5px]" />
              </Button>
            </HoverHint>

            <HoverHint
              side="bottom"
              content={
                <span className="flex items-center gap-3">
                  <span>{t("sidebar.automations", { defaultValue: "Automations" })}</span>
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
                aria-label={t("sidebar.automations", { defaultValue: "Automations" })}
                aria-keyshortcuts={sidebarShortcutAria("automations")}
                aria-current={view === "automations" ? "page" : undefined}
                onClick={onOpenAutomations}
                onPointerEnter={onSettingsIntent}
                onFocus={onSettingsIntent}
                className={cn(
                  "host-no-drag h-7 w-7 rounded-lg p-0",
                  view === "automations"
                    ? "bg-foreground/[0.07] text-foreground dark:bg-white/[0.10]"
                    : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
                )}
              >
                <AutomationsIcon className="h-[15px] w-[15px]" />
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
                  "host-no-drag h-7 w-7 rounded-lg p-0",
                  view === "settings"
                    ? "bg-foreground/[0.07] text-foreground dark:bg-white/[0.10]"
                    : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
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
                className="host-no-drag h-7 w-7 rounded-lg p-0 text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground"
              >
                <ThemeToggleIcon theme={theme} className="h-[16.5px] w-[16.5px] [stroke-width:1.75]" />
              </Button>
            </HoverHint>
          </div>
        </div>
      </div>
    </header>
  );
}
