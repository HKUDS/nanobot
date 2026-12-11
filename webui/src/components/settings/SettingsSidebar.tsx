import {
  AboutIcon,
  Activity,
  AdvancedIcon,
  AppearanceIcon,
  Bell,
  CapabilitiesIcon,
  Check,
  ChevronDown,
  ChevronLeft,
  LogOut,
  ModelsIcon,
  OverviewIcon,
  RestartIcon,
  Search,
  StopIcon,
  SystemIcon,
  type IconComponent,
} from "@/icons";
import { useContext, useRef, useState } from "react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { HostNavigationContext, HostSwitcher } from "@/components/remote/HostSwitcher";
import { useTranslation } from "react-i18next";

import {
  SIDEBAR_SELECTION_ITEM_CLASS,
  SidebarSelectionHighlight,
} from "@/components/SidebarSelectionHighlight";
import { isCapabilitySection, type SettingsSectionKey } from "@/components/settings/contracts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";

const SIDEBAR_ROW = "touch-target flex h-9 w-full items-center justify-start gap-2 rounded-xl px-2.5 text-left text-ui font-normal";

const SETTINGS_NAV_ITEMS: Array<{ key: SettingsSectionKey; icon: IconComponent; fallback: string }> = [
  { key: "overview", icon: OverviewIcon, fallback: "Overview" },
  { key: "usage", icon: Activity, fallback: "Usage" },
  { key: "appearance", icon: AppearanceIcon, fallback: "Appearance" },
  { key: "notifications", icon: Bell, fallback: "Notifications" },
  { key: "models", icon: ModelsIcon, fallback: "Models" },
  { key: "capabilities", icon: CapabilitiesIcon, fallback: "Capabilities" },
  { key: "runtime", icon: SystemIcon, fallback: "System" },
  { key: "advanced", icon: AdvancedIcon, fallback: "Advanced" },
  { key: "about", icon: AboutIcon, fallback: "About" },
];

export function standaloneSectionTitle(section: SettingsSectionKey): string {
  if (section === "apps") return "Apps";
  if (section === "automations") return "Automations";
  if (section === "skills") return "Skills";
  if (section === "channels") return "Channels";
  return SETTINGS_NAV_ITEMS.find((item) => item.key === section)?.fallback ?? "Settings";
}

interface SettingsSidebarProps {
  activeSection: SettingsSectionKey;
  onSelectSection: (section: SettingsSectionKey) => void;
  onBackToChat: () => void;
  onOpenSearch?: () => void;
  onLogout?: () => void;
  onStopInstance?: (trigger: HTMLButtonElement) => void;
  stopDisabled?: boolean;
  hostChromeInset?: boolean;
  onRestart?: () => void;
  isRestarting?: boolean;
  restartPending?: boolean;
  isNativeHost?: boolean;
  hideHostSwitcher?: boolean;
  hideBackButton?: boolean;
}

export function SettingsSidebar(props: SettingsSidebarProps) {
  const {
    activeSection,
    onSelectSection,
    onBackToChat,
    onOpenSearch,
    onLogout,
    onStopInstance,
    stopDisabled,
    hostChromeInset,
    onRestart,
    isRestarting,
    restartPending,
    isNativeHost,
    hideHostSwitcher = false,
    hideBackButton = false,
  } = props;
  const { t } = useTranslation();
  const hostNavigation = useContext(HostNavigationContext);
  const mobile = useMediaQuery("(max-width: 1023px)");
  const restartLabel = isRestarting
    ? t(isNativeHost ? "app.system.restartingEngine" : "app.system.restarting")
    : t("app.system.restartAction");
  const navSection = isCapabilitySection(activeSection) ? "capabilities" : activeSection;
  const activeNavItemRef = useRef<HTMLButtonElement>(null);
  const activeItem = SETTINGS_NAV_ITEMS.find((item) => item.key === navSection)
    ?? SETTINGS_NAV_ITEMS[0];
  const activeLabel = t(`settings.nav.${activeItem.key}`, {
    defaultValue: activeItem.fallback,
  });

  if (mobile) {
    return <MobileSettingsNavigation {...props} navSection={navSection}
      activeLabel={activeLabel} restartLabel={restartLabel} />;
  }

  return (
    <aside
      className={cn(
        "flex w-full shrink-0 select-none flex-col bg-settings-canvas px-3 pb-2 lg:sticky lg:top-0 lg:w-48 lg:px-0 lg:pb-10",
        hostChromeInset ? "pt-10 lg:pt-[4.75rem]" : "pt-4 lg:pt-10",
      )}
    >
      {!hideBackButton ? (
        <button
          type="button"
          onClick={onBackToChat}
          aria-label={t("settings.backToChat")}
          className={cn(
            "touch-target mb-2 inline-flex h-9 w-9 items-center justify-center rounded-xl text-ui text-sidebar-content transition-colors duration-150 motion-reduce:transition-none focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ring hover:text-foreground lg:mb-3",
            hostChromeInset && "-ml-1",
          )}
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
        </button>
      ) : null}

      {onOpenSearch ? (
        <button
          type="button"
          onClick={onOpenSearch}
          aria-label={t("settings.search.trigger")}
          aria-keyshortcuts="/ Control+F Meta+F"
          className={cn(
            SIDEBAR_ROW,
            "mb-2.5 border border-border/45 bg-settings-surface/75 text-sidebar-content transition-colors settings-hover hover:border-border/75 hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ring dark:border-white/[0.08]",
          )}
        >
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{t("settings.search.trigger")}</span>
          <kbd
            aria-hidden
            className="shrink-0 rounded-md border border-border/55 bg-background/70 px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted-foreground/80 dark:border-white/[0.1]"
          >
            /
          </kbd>
        </button>
      ) : null}

      <nav
        aria-label={t("settings.sidebar.ariaLabel")}
        className="w-full"
      >
        <SidebarSelectionHighlight
          targetRef={activeNavItemRef}
          activeId={navSection}
          scope="settings"
          className="relative hidden space-y-1 lg:block"
        >
          {SETTINGS_NAV_ITEMS.map(({ key, icon: Icon, fallback }) => {
            const active = key === navSection;
            return (
              <button
                ref={active ? activeNavItemRef : undefined}
                key={key}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => onSelectSection(key)}
                className={cn(
                  SIDEBAR_ROW,
                  SIDEBAR_SELECTION_ITEM_CLASS,
                  active
                    ? "text-sidebar-accent-foreground"
                    : "text-sidebar-content settings-hover hover:text-foreground",
                )}
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden />
                <span className="truncate">
                  {t(`settings.nav.${key}`, { defaultValue: fallback })}
                </span>
              </button>
            );
          })}
        </SidebarSelectionHighlight>
      </nav>

      <div className="mt-4 grid gap-1 border-t border-border/35 pt-4 dark:border-white/[0.06]">
        {onRestart ? (
          <Button
            type="button"
            variant="ghost"
            onClick={onRestart}
            disabled={isRestarting}
            aria-describedby={restartPending ? "settings-restart-status" : undefined}
            className={cn(SIDEBAR_ROW, "settings-hover",
              restartPending && !isRestarting
                ? "settings-restart-pending text-orange-600 hover:text-orange-700 dark:text-orange-400 dark:hover:text-orange-300"
                : "text-sidebar-content hover:text-foreground")}
          >
            {isRestarting ? <LoadingRing className="h-4 w-4" />
              : <RestartIcon className="h-4 w-4" aria-hidden />}
            <span>{restartLabel}</span>
          </Button>
        ) : null}
        {onStopInstance ? (
          <Button type="button" variant="ghost" onClick={(event) => onStopInstance(event.currentTarget)} disabled={stopDisabled}
            className={cn(SIDEBAR_ROW, "text-sidebar-content hover:bg-destructive/10 hover:text-destructive")}>
            <StopIcon className="h-4 w-4" aria-hidden />
            <span>{t("app.system.stopInstance")}</span>
          </Button>
        ) : null}
        {onLogout ? (
          <Button
            type="button"
            variant="ghost"
            onClick={onLogout}
            className={cn(SIDEBAR_ROW, "text-sidebar-content hover:bg-destructive/10 hover:text-destructive")}
          >
            <LogOut className="h-4 w-4" aria-hidden />
            <span>{t("app.account.logout")}</span>
          </Button>
        ) : null}
        {!hideHostSwitcher && hostNavigation && <HostSwitcher className={SIDEBAR_ROW} />}
      </div>
    </aside>
  );
}

// Mount only on narrow screens so an open menu cannot survive a switch to desktop.
function MobileSettingsNavigation({
  navSection,
  activeLabel,
  restartLabel,
  onSelectSection,
  onBackToChat,
  onOpenSearch,
  onLogout,
  onStopInstance,
  stopDisabled,
  hostChromeInset,
  onRestart,
  isRestarting,
  restartPending,
  hideHostSwitcher = false,
  hideBackButton = false,
}: SettingsSidebarProps & {
  navSection: SettingsSectionKey;
  activeLabel: string;
  restartLabel: string;
}) {
  const { t } = useTranslation();
  const hostNavigation = useContext(HostNavigationContext);
  const [open, setOpen] = useState(false);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const restart = () => { setOpen(false); onRestart?.(); };
  const logout = () => { setOpen(false); onLogout?.(); };
  const restartTone = restartPending && !isRestarting
    ? "text-orange-600 hover:text-orange-700 dark:text-orange-400 dark:hover:text-orange-300"
    : "text-muted-foreground hover:text-foreground";
  const restartIcon = isRestarting ? <LoadingRing className="h-4 w-4" />
    : <RestartIcon className="h-4 w-4" aria-hidden />;
  const restartAction = onRestart ? (
    <Button type="button" variant="ghost" disabled={isRestarting}
      onClick={restart}
      className={cn("h-11 shrink-0 gap-2 px-3 text-sm font-normal", restartTone)}
    >
      {restartIcon}
      {restartLabel}
    </Button>
  ) : null;

  return (
    <aside className={cn("shrink-0 bg-settings-canvas",
      hostChromeInset ? "pt-10" : "pt-[env(safe-area-inset-top)]")}
    >
      <div
        className={cn(
          "grid h-11 items-center px-3",
          onOpenSearch && !hideHostSwitcher && hostNavigation
            ? "grid-cols-[4.75rem_minmax(0,1fr)_4.75rem]"
            : "grid-cols-[2.25rem_minmax(0,1fr)_2.25rem]",
        )}
      >
        {!hideBackButton ? (
          <Button size="icon" type="button" variant="ghost" onClick={onBackToChat}
            aria-label={t("settings.backToChat")}
            className="h-9 w-9 rounded-xl p-0 text-sidebar-content"
          >
            <ChevronLeft className="h-4 w-4" aria-hidden />
          </Button>
        ) : <span aria-hidden />}
        <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
          <DropdownMenuTrigger asChild>
            <Button ref={menuTrigger} type="button" variant="ghost"
              aria-label={`${t("settings.sidebar.title")}: ${activeLabel}`}
              className="h-9 min-w-0 max-w-full justify-self-center gap-1.5 px-2.5 text-[14.5px] font-medium"
            >
              <span className="truncate">{activeLabel}</span>
              <ChevronDown className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none", open && "rotate-180")} aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="center" sideOffset={6} collisionPadding={12}
            aria-label={t("settings.sidebar.ariaLabel")} aria-labelledby={undefined}
            className="w-60 max-w-[calc(100vw-1.5rem)] data-[state=open]:slide-in-from-top-1 data-[state=closed]:slide-out-to-top-1 data-[state=open]:duration-150 data-[state=closed]:duration-100 motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none"
          >
            {SETTINGS_NAV_ITEMS.map(({ key, icon: Icon, fallback }) => {
              const active = key === navSection;
              return (
                <DropdownMenuItem key={key}
                  aria-current={active ? "page" : undefined}
                  onSelect={() => onSelectSection(key)}
                  className={cn("min-h-11 gap-3 text-sm font-normal",
                    active ? "bg-sidebar-accent text-foreground" : "text-sidebar-content")}
                >
                  <Icon aria-hidden />
                  <span className="min-w-0 flex-1 truncate">
                    {t(`settings.nav.${key}`, { defaultValue: fallback })}
                  </span>
                  {active ? <Check aria-hidden /> : null}
                </DropdownMenuItem>
              );
            })}
            {onRestart || onStopInstance || onLogout ? <DropdownMenuSeparator /> : null}
            {onRestart ? (
              <DropdownMenuItem disabled={isRestarting} onSelect={restart}
                className={cn("min-h-11 gap-3 text-sm font-normal", restartTone)}
              >{restartIcon}{restartLabel}</DropdownMenuItem>
            ) : null}
            {onStopInstance ? (
              <DropdownMenuItem disabled={stopDisabled} onSelect={() => {
                setOpen(false);
                if (menuTrigger.current) onStopInstance(menuTrigger.current);
              }}
                className="min-h-11 gap-3 text-sm font-normal text-sidebar-content focus:bg-destructive/10 focus:text-destructive">
                <StopIcon className="h-4 w-4" aria-hidden />
                <span>{t("app.system.stopInstance")}</span>
              </DropdownMenuItem>
            ) : null}
            {onLogout ? (
              <DropdownMenuItem onSelect={logout}
                className="min-h-11 gap-3 text-sm font-normal text-sidebar-content hover:bg-destructive/10 hover:text-destructive focus:bg-destructive/10 focus:text-destructive"
              >
                <LogOut className="h-4 w-4" aria-hidden />
                <span>{t("app.account.logout")}</span>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="flex items-center justify-end gap-1">
          {onOpenSearch ? (
            <Button
              size="icon"
              type="button"
              variant="ghost"
              onClick={onOpenSearch}
              aria-label={t("settings.search.trigger")}
              aria-keyshortcuts="/ Control+F Meta+F"
              className="h-9 w-9 rounded-xl p-0 text-sidebar-content hover:text-foreground"
            >
              <Search className="h-4 w-4" aria-hidden />
            </Button>
          ) : null}
          {!hideHostSwitcher && hostNavigation && <HostSwitcher collapsed />}
        </div>
      </div>
      {onRestart && (restartPending || isRestarting) ? (
        <div className="flex min-h-11 items-center justify-between gap-2 px-4 pb-1">
          <p role="status" className="text-xs leading-5 text-muted-foreground">
            {isRestarting ? restartLabel : t("settings.status.savedRestartApply")}
          </p>
          {restartAction}
        </div>
      ) : null}
    </aside>
  );
}
