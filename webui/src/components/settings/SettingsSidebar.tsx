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
import { useContext, useRef, useState, type MouseEventHandler, type ReactNode } from "react";
import { HoverChevron } from "@/components/ui/control-chevron";
import { LoadingRing } from "@/components/ui/loading-ring";
import { HostNavigationContext, HostSwitcher } from "@/components/remote/HostSwitcher";
import { useTranslation } from "react-i18next";

import {
  SIDEBAR_SELECTION_ITEM_CLASS,
  SidebarSelectionHighlight,
} from "@/components/SidebarSelectionHighlight";
import { sectionGroup, type SettingsSectionKey } from "@/components/settings/contracts";
import { SettingsSidebarSearch, SIDEBAR_ICON_BUTTON, type SidebarSearchProps } from "./SettingsSidebarSearch";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, compactAlert,
} from "@/components/ui/alert-dialog";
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
const MENU_ROW = "min-h-11 gap-3 text-sm font-normal";
const DESTRUCTIVE_HOVER = "text-sidebar-content hover:bg-destructive/10 hover:text-destructive";
const DESTRUCTIVE_FOCUS = "focus:bg-destructive/10 focus:text-destructive";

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

interface SettingsSidebarProps extends Partial<SidebarSearchProps> {
  activeSection: SettingsSectionKey;
  onSelectSection: (section: SettingsSectionKey) => void;
  onBackToChat: () => void;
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
  const mobile = useMediaQuery("(max-width: 1023px)");
  return <SettingsNavigation key={mobile ? "menu" : "sidebar"} {...props} mobile={mobile} />;
}

function SettingsNavigation(props: SettingsSidebarProps & { mobile: boolean }) {
  const { mobile, onLogout, onStopInstance, onRestart, isRestarting, restartPending } = props;
  const { t } = useTranslation();
  const hostNavigation = useContext(HostNavigationContext);
  const [open, setOpen] = useState(false);
  const [confirmingLogout, setConfirmingLogout] = useState(false);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const logoutTrigger = useRef<HTMLButtonElement | null>(null);
  const logoutConfirmed = useRef(false);
  const activeNavItemRef = useRef<HTMLButtonElement>(null);
  function requestLogout(triggerEl: HTMLButtonElement | null) {
    logoutTrigger.current = triggerEl;
    logoutConfirmed.current = false;
    setConfirmingLogout(true);
  }
  const navSection = sectionGroup(props.activeSection);
  const navLabel = t("settings.sidebar.ariaLabel");
  const sections = SETTINGS_NAV_ITEMS.map(({ key, icon, fallback }) => ({
    key, icon, active: key === navSection, label: t(`settings.nav.${key}`, { defaultValue: fallback }),
  }));
  const items = sections.map(({ key, icon: Icon, active, label }) => {
    const select = () => props.onSelectSection(key);
    const current = active ? "page" : undefined;
    if (mobile) {
      return (
        <DropdownMenuItem key={key} aria-current={current} onSelect={select}
          className={cn(MENU_ROW, active ? "bg-sidebar-accent text-foreground" : "text-sidebar-content")}
        >
          <Icon aria-hidden />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          {active && <Check aria-hidden />}
        </DropdownMenuItem>
      );
    }
    return (
      <button key={key} type="button" ref={active ? activeNavItemRef : undefined}
        aria-current={current} onClick={select}
        className={cn(SIDEBAR_ROW, SIDEBAR_SELECTION_ITEM_CLASS,
          active ? "text-sidebar-accent-foreground" : "hover-action text-sidebar-content")}
      >
        <Icon className="h-4 w-4 shrink-0" aria-hidden />
        <span className="truncate">{label}</span>
        <HoverChevron className="ms-auto" />
      </button>
    );
  });

  const { searchItems, onSelectSearchDestination, onSearchEnglishLoaded } = props;
  const search = searchItems && onSelectSearchDestination && (
    <SettingsSidebarSearch mobile={mobile} searchItems={searchItems}
      onSelectSearchDestination={onSelectSearchDestination} onSearchEnglishLoaded={onSearchEnglishLoaded} />
  );
  const switcher = !props.hideHostSwitcher && hostNavigation && (
    mobile ? <HostSwitcher collapsed /> : <HostSwitcher className={SIDEBAR_ROW} />
  );
  const backProps = {
    onClick: props.onBackToChat,
    "aria-label": t("settings.backToChat"),
    children: <ChevronLeft className="h-4 w-4" aria-hidden />,
  };
  const restartLabel = isRestarting
    ? t(props.isNativeHost ? "app.system.restartingEngine" : "app.system.restarting")
    : t("app.system.restartAction");
  const pending = restartPending && !isRestarting;
  const restartTone = pending
    ? "text-orange-600 hover:text-orange-700 dark:text-orange-400 dark:hover:text-orange-300"
    : mobile ? "text-muted-foreground hover:text-foreground" : "text-sidebar-content hover:text-foreground";
  const restartIcon = isRestarting ? <LoadingRing className="h-4 w-4" />
    : <RestartIcon className="h-4 w-4" aria-hidden />;
  function afterClose(run: () => void) {
    return () => {
      setOpen(false);
      run();
    };
  }
  function action(icon: ReactNode, label: string, run: () => void, options: {
    disabled?: boolean;
    kind: "restart" | "stop" | "logout";
    onClick?: MouseEventHandler<HTMLButtonElement>;
  }) {
    const { disabled, kind, onClick } = options;
    const restart = kind === "restart";
    if (mobile) {
      const destructive = cn(DESTRUCTIVE_HOVER, DESTRUCTIVE_FOCUS);
      return (
        <DropdownMenuItem disabled={disabled} onSelect={afterClose(run)} className={cn(MENU_ROW, restart ? restartTone : destructive)}>
          {icon}{restart ? label : <span>{label}</span>}
        </DropdownMenuItem>
      );
    }
    const tone = restart
      ? cn("settings-hover", pending && "settings-restart-pending", restartTone)
      : cn(DESTRUCTIVE_HOVER, "focus-visible:bg-destructive/10 focus-visible:text-destructive");
    return (
      <Button type="button" variant="ghost" disabled={disabled} onClick={onClick ?? run}
        aria-describedby={restart && restartPending ? "settings-restart-status" : undefined} className={cn(SIDEBAR_ROW, tone)}>
        {icon}<span>{label}</span>
      </Button>
    );
  }
  const hasDestructiveActions = Boolean(onStopInstance || onLogout);
  const restartAction = onRestart && action(restartIcon, restartLabel, onRestart, { kind: "restart", disabled: isRestarting });
  const stopAction = onStopInstance && action(<StopIcon className="h-4 w-4" aria-hidden />, t("app.system.stopInstance"), () => {
    if (menuTrigger.current) onStopInstance(menuTrigger.current);
  }, { kind: "stop", disabled: props.stopDisabled, onClick: event => onStopInstance(event.currentTarget) });
  const logoutAction = onLogout && action(<LogOut className="h-4 w-4" aria-hidden />, t("app.account.logout"), () => {
    requestLogout(menuTrigger.current);
  }, { kind: "logout", onClick: event => requestLogout(event.currentTarget) });
  const mobileActions = (onRestart || hasDestructiveActions) && <>
    <DropdownMenuSeparator />
    {restartAction}
    {onRestart && hasDestructiveActions && <DropdownMenuSeparator />}
    {stopAction}
    {logoutAction}
  </>;
  const logoutDialog = onLogout && (
    <AlertDialog open={confirmingLogout} onOpenChange={setConfirmingLogout}>
      <AlertDialogContent className={compactAlert.content} onCloseAutoFocus={(event) => {
        if (logoutConfirmed.current) {
          logoutConfirmed.current = false;
          return;
        }
        event.preventDefault();
        logoutTrigger.current?.focus();
      }}>
        <AlertDialogHeader className={compactAlert.header}>
          <AlertDialogTitle className={compactAlert.title}>{t("app.account.logoutConfirmTitle")}</AlertDialogTitle>
          <AlertDialogDescription className="text-ui">{t("app.account.logoutConfirmDescription")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={compactAlert.footer}>
          <AlertDialogCancel className={compactAlert.cancel}>{t("settings.actions.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              logoutConfirmed.current = true;
              onLogout();
            }}
            className={compactAlert.destructive}
          >
            {t("app.account.logout")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  if (!mobile) {
    return <>
      <aside className={cn(
        "flex w-full shrink-0 select-none flex-col bg-settings-canvas px-[var(--page-gutter)] pb-2 lg:sticky lg:top-0 lg:w-48 lg:px-0 lg:pb-10",
        props.hostChromeInset ? "pt-10 lg:pt-[4.75rem]" : "pt-4 lg:pt-10",
      )}>
        {(!props.hideBackButton || search) && (
          <div className="mb-2 flex items-center gap-1 lg:mb-2.5">
            {!props.hideBackButton && <button type="button" {...backProps} className={cn(
              SIDEBAR_ICON_BUTTON, "text-ui",
              props.hostChromeInset && "-ml-1",
            )} />}
            {search}
          </div>
        )}
        <nav aria-label={navLabel} className="w-full">
          <SidebarSelectionHighlight
            targetRef={activeNavItemRef}
            activeId={navSection}
            scope="settings"
            highlightClassName="settings-current-indicator bg-sidebar-accent-foreground"
            className="relative hidden space-y-1 lg:block"
          >
            {items}
          </SidebarSelectionHighlight>
        </nav>
        {(onRestart || hasDestructiveActions || switcher) && (
          <div className="mt-4 grid gap-2 border-t border-border/35 pt-4 dark:border-white/[0.06]">
            {restartAction}
            {hasDestructiveActions && (
              <div className={cn(
                "grid gap-2",
                onRestart && "mt-1 border-t border-border/25 pt-3 dark:border-white/[0.05]",
              )}>
                {stopAction}
                {logoutAction}
              </div>
            )}
            {switcher}
          </div>
        )}
      </aside>
      {logoutDialog}
    </>;
  }

  const activeLabel = (sections.find(item => item.active) ?? sections[0]).label;
  return <>
    <aside className={cn("shrink-0 bg-settings-canvas",
      props.hostChromeInset ? "pt-10" : "pt-[env(safe-area-inset-top)]")}
    >
      <div className={cn("grid h-11 items-center px-[var(--page-gutter)]", search && switcher
        ? "grid-cols-[4.75rem_minmax(0,1fr)_4.75rem] [@media(pointer:coarse)]:grid-cols-[5.75rem_minmax(0,1fr)_5.75rem]"
        : "grid-cols-[2.25rem_minmax(0,1fr)_2.25rem] [@media(pointer:coarse)]:grid-cols-[2.75rem_minmax(0,1fr)_2.75rem]")}
      >
        {props.hideBackButton ? <span aria-hidden /> : (
          <Button size="icon" type="button" variant="ghost" {...backProps}
            className="h-9 w-9 rounded-xl p-0 text-sidebar-content" />
        )}
        <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
          <DropdownMenuTrigger asChild>
            <Button ref={menuTrigger} type="button" variant="ghost"
              aria-label={`${t("settings.sidebar.title")}: ${activeLabel}`}
              className="h-9 min-w-0 max-w-full justify-self-center gap-1.5 px-2.5 text-control-label"
            >
              <span className="truncate">{activeLabel}</span>
              <ChevronDown className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none", open && "rotate-180")} aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="center" sideOffset={6} collisionPadding={12}
            aria-label={navLabel} aria-labelledby={undefined}
            className="w-60 max-w-[calc(100vw-1.5rem)] data-[state=open]:slide-in-from-top-1 data-[state=closed]:slide-out-to-top-1 data-[state=open]:duration-150 data-[state=closed]:duration-100 motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none"
          >
            {items}
            {mobileActions}
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="flex items-center justify-end gap-1">
          {search}
          {switcher}
        </div>
      </div>
      {onRestart && (restartPending || isRestarting) && (
        <ToastViewport surface="settings-restart">
          <PersistentToast
            statusId="settings-restart-status"
            tone="success"
            icon={isRestarting ? restartIcon : RestartIcon}
            iconClassName={isRestarting ? undefined : "text-orange-600 dark:text-orange-400"}
            message={isRestarting ? restartLabel : t("settings.status.savedRestartApply")}
            action={{ label: restartLabel, disabled: isRestarting, run: afterClose(onRestart) }}
          />
        </ToastViewport>
      )}
    </aside>
    {logoutDialog}
  </>;
}
