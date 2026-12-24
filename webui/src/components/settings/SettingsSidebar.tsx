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
  StopIcon,
  SystemIcon,
  type IconComponent,
} from "@/icons";
import { useContext, useRef, useState } from "react";
import { HoverChevron } from "@/components/ui/control-chevron";
import { LoadingRing } from "@/components/ui/loading-ring";
import { HostNavigationContext, HostSwitcher } from "@/components/remote/HostSwitcher";
import { useTranslation } from "react-i18next";

import {
  SIDEBAR_SELECTION_ITEM_CLASS,
  SidebarSelectionHighlight,
} from "@/components/SidebarSelectionHighlight";
import { isCapabilitySection, type SettingsSectionKey } from "@/components/settings/contracts";
import { SettingsSidebarSearch } from "@/components/settings/SettingsSidebarSearch";
import type {
  SettingsSearchDestination,
  SettingsSearchItem,
} from "@/components/settings/settings-search-index";
import { Button } from "@/components/ui/button";
import { PersistentToast, ToastViewport } from "@/components/ui/toast";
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
  searchItems?: readonly SettingsSearchItem[];
  onSelectSearchDestination?: (destination: SettingsSearchDestination) => void;
  onSearchEnglishLoaded?: () => void;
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
    searchItems,
    onSelectSearchDestination,
    onSearchEnglishLoaded,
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
      {!hideBackButton || (searchItems && onSelectSearchDestination) ? (
        <div className="mb-2 flex items-center gap-1 lg:mb-2.5">
          {!hideBackButton ? (
            <button
              type="button"
              onClick={onBackToChat}
              aria-label={t("settings.backToChat")}
              className={cn(
                "touch-target inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-ui text-sidebar-content transition-colors duration-150 motion-reduce:transition-none focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ring hover:text-foreground",
                hostChromeInset && "-ml-1",
              )}
            >
              <ChevronLeft className="h-4 w-4" aria-hidden />
            </button>
          ) : null}
          {searchItems && onSelectSearchDestination ? (
            <SettingsSidebarSearch
              items={searchItems}
              onSelect={onSelectSearchDestination}
              onEnglishLoaded={onSearchEnglishLoaded}
            />
          ) : null}
        </div>
      ) : null}

      <nav
        aria-label={t("settings.sidebar.ariaLabel")}
        className="w-full"
      >
        <SidebarSelectionHighlight
          targetRef={activeNavItemRef}
          activeId={navSection}
          scope="settings"
          highlightClassName="settings-current-indicator bg-sidebar-accent-foreground"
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
                    : "hover-action text-sidebar-content",
                )}
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden />
                <span className="truncate">
                  {t(`settings.nav.${key}`, { defaultValue: fallback })}
                </span>
                <HoverChevron className="ms-auto" />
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

function MobileSettingsNavigation({
  navSection,
  activeLabel,
  restartLabel,
  onSelectSection,
  onBackToChat,
  searchItems,
  onSelectSearchDestination,
  onSearchEnglishLoaded,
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

  return (
    <aside className={cn("shrink-0 bg-settings-canvas",
      hostChromeInset ? "pt-10" : "pt-[env(safe-area-inset-top)]")}
    >
      <div
        className={cn(
          "grid h-11 items-center px-3",
          searchItems && onSelectSearchDestination && !hideHostSwitcher && hostNavigation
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
          {searchItems && onSelectSearchDestination ? (
            <SettingsSidebarSearch
              mobile
              items={searchItems}
              onSelect={onSelectSearchDestination}
              onEnglishLoaded={onSearchEnglishLoaded}
            />
          ) : null}
          {!hideHostSwitcher && hostNavigation && <HostSwitcher collapsed />}
        </div>
      </div>
      {onRestart && (restartPending || isRestarting) ? (
        <ToastViewport surface="settings-restart">
          <PersistentToast
            statusId="settings-restart-status"
            tone="success"
            icon={isRestarting ? <LoadingRing className="h-4 w-4" /> : RestartIcon}
            iconClassName={isRestarting ? undefined : "text-orange-600 dark:text-orange-400"}
            message={isRestarting ? restartLabel : t("settings.status.savedRestartApply")}
            action={{
              label: restartLabel,
              disabled: isRestarting,
              run: restart,
            }}
          />
        </ToastViewport>
      ) : null}
    </aside>
  );
}
