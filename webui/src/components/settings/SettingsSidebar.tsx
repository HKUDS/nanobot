import { AboutIcon, Activity, AdvancedIcon, AppearanceIcon, Bell, CapabilitiesIcon, Check, ChevronDown, ChevronLeft, LogOut, ModelsIcon, OverviewIcon, RestartIcon, StopIcon, SystemIcon, type IconComponent, Search, X } from "@/icons";
import { useContext, useRef, useState, type MouseEventHandler, type ReactNode, type KeyboardEvent, useEffect, useId, useLayoutEffect, useMemo } from "react";
import { HoverChevron } from "@/components/ui/control-chevron";
import { LoadingRing } from "@/components/ui/loading-ring";
import { HostNavigationContext, HostSwitcher } from "@/components/remote/HostSwitcher";
import { useTranslation } from "react-i18next";
import { SIDEBAR_SELECTION_ITEM_CLASS, SidebarSelectionHighlight } from "@/components/SidebarSelectionHighlight";
import { sectionGroup, type SettingsSectionKey } from "@/components/settings/contracts";
import { Button } from "@/components/ui/button";
import { PersistentToast, ToastViewport } from "@/components/ui/toast";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import { AnimatePresence, m } from "motion/react";
import { matchSettingsSearchItems, type SettingsSearchDestination, type SettingsSearchItem } from "@/components/settings/settings-search-index";
import { moveOption } from "@/components/ui/form-control";
import { MOTION_EASE, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Scrollbar } from "@/components/ui/scrollbar";
import { loadLocaleResources } from "@/i18n";
import { observeSize } from "@/lib/layout-batch";
const SIDEBAR_ICON_BUTTON = "touch-target inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-sidebar-content transition-colors duration-150 motion-reduce:transition-none hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ring";
const HEIGHT_SPRING = { type: "spring", stiffness: 460, damping: 38, mass: 0.8 } as const;
const ITEM_MOTION = {
  layout: "position", initial: { opacity: 0, y: -4 },
  animate: { opacity: 1, y: 0, transition: { duration: 0.15, ease: MOTION_EASE } },
  exit: { opacity: 0, scale: 0.98, transition: { duration: 0.11, ease: MOTION_EASE } },
  transition: { layout: MOTION_SPRINGS.smooth },
} as const;
const SIDEBAR_ROW = "touch-target flex h-9 w-full items-center justify-start gap-2 rounded-xl px-2.5 text-left text-ui font-normal";
const MENU_ROW = "min-h-11 gap-3 text-sm font-normal";
const DESTRUCTIVE_HOVER = "text-sidebar-content hover:bg-destructive/10 hover:text-destructive";
const DESTRUCTIVE_FOCUS = "focus:bg-destructive/10 focus:text-destructive";
const preventDefault = (event: { preventDefault(): void }) => { event.preventDefault(); };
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
const STANDALONE_TITLES: Partial<Record<SettingsSectionKey, string>> = {
  apps: "Apps", automations: "Automations", skills: "Skills", channels: "Channels",
};
export function standaloneSectionTitle(section: SettingsSectionKey): string {
  return STANDALONE_TITLES[section] ?? SETTINGS_NAV_ITEMS.find(i => i.key === section)?.fallback ?? "Settings";
}
function SettingsSidebarSearch({ searchItems, onSelectSearchDestination, onSearchEnglishLoaded, mobile }: {
  searchItems: readonly SettingsSearchItem[]; onSelectSearchDestination: (d: SettingsSearchDestination) => void;
  onSearchEnglishLoaded?: () => void; mobile: boolean;
}) {
  const { t, i18n } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const pillId = useId();
  const listboxId = `${pillId}-listbox`;
  const optionId = (i: number) => `${pillId}-option-${i}`;
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const [committedQuery, setCommittedQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [listHeight, setListHeight] = useState<number | null>(null);
  const composing = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const keyboardNav = useRef(false);
  const jumping = useRef(false);
  const locale = i18n.resolvedLanguage ?? i18n.language ?? "en";
  const focusInput = () => inputRef.current?.focus({ preventScroll: true });
  useEffect(() => {
    if (!expanded) return;
    if (!mobile) focusInput();
    if (locale !== "en" && !i18n.hasResourceBundle("en", "common")) {
      void loadLocaleResources("en").then(() => onSearchEnglishLoaded?.()).catch(() => {});
    }
  }, [expanded, i18n, locale, mobile, onSearchEnglishLoaded]);
  const hasQuery = committedQuery.trim().length > 0;
  const matches = useMemo(() => expanded ? matchSettingsSearchItems(searchItems, committedQuery) : [], [committedQuery, expanded, searchItems]);
  const hasMatches = matches.length > 0;
  const showResults = hasMatches || (expanded && hasQuery);
  const activeIndex = Math.max(0, matches.findIndex(item => item.id === activeId));
  const activeItem = matches[activeIndex];
  const activeOption = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!hasMatches || !keyboardNav.current) return;
    keyboardNav.current = false;
    activeOption.current?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, hasMatches, matches]);
  useLayoutEffect(() => {
    if (!showResults) return setListHeight(null);
    const node = resultsRef.current;
    if (!node) return;
    const updateHeight = () => { if (node.offsetHeight > 0) setListHeight(node.offsetHeight); };
    updateHeight();
    return observeSize(node, updateHeight);
  }, [showResults, matches]);
  const clearQuery = () => { setQuery(""); setCommittedQuery(""); setActiveId(null); };
  const changeOpen = (open: boolean) => {
    setExpanded(open);
    if (open) return;
    composing.current = false; clearQuery(); setListHeight(null);
  };
  const choose = ({ section, targetId, fallbackTargetId, featureDialog, openAdvanced }: SettingsSearchItem) => {
    jumping.current = true; changeOpen(false);
    onSelectSearchDestination({ section, targetId, fallbackTargetId, featureDialog, openAdvanced });
  };
  const activate = (item: SettingsSearchItem, keyboard: boolean) => { keyboardNav.current = keyboard; setActiveId(item.id); };
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
    const next = moveOption(event, activeIndex, matches.length, "combobox");
    if (next !== undefined) activate(matches[next], true);
    else if (event.key === "Enter" && activeItem) { event.preventDefault(); choose(activeItem); }
    else if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); changeOpen(false);
      requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
    }
  };
  const triggerLabel = t("settings.search.trigger");
  const iconTrigger = <button ref={triggerRef} type="button" aria-label={triggerLabel}
    onClick={mobile ? undefined : () => changeOpen(true)} className={`${SIDEBAR_ICON_BUTTON} settings-hover`}>
    <Search className="h-4 w-4" aria-hidden />
  </button>;
  if (!expanded && !mobile) return iconTrigger;
  const Row = motionAllowed ? m.li : "li";
  const resultsList = <m.div initial={false} transition={HEIGHT_SPRING} className="overflow-hidden"
    animate={motionAllowed && listHeight !== null ? { height: listHeight } : undefined}>
    <div ref={resultsRef}>
      {hasMatches ? <ul id={listboxId} role="listbox" aria-label={triggerLabel} className="relative max-h-64 overflow-y-auto p-1">
        <Scrollbar compact />
        <AnimatePresence initial={false} mode="popLayout">
          {matches.map((item, i) => {
            const active = i === activeIndex;
            return <Row key={item.id} role="none" {...(motionAllowed && ITEM_MOTION)}>
              <button ref={active ? activeOption : undefined} id={optionId(i)} type="button" role="option"
                aria-selected={active} onMouseDown={preventDefault} onMouseEnter={() => activate(item, false)}
                onClick={() => choose(item)} className={cn(
                  "relative flex h-8 w-full items-center justify-between gap-3 rounded-lg px-2.5 text-left text-[13px] leading-5 transition-colors",
                  active ? "text-foreground" : "text-foreground/88 hover:text-foreground",
                  !motionAllowed && active && "bg-sidebar-accent",
                )}>
                {motionAllowed && active && <m.span aria-hidden layoutId={`settings-search-pill-${pillId}`} transition={MOTION_SPRINGS.snappy}
                    className="pointer-events-none absolute inset-0 rounded-lg bg-sidebar-accent" />}
                <span className="relative z-10 min-w-0 truncate">{item.title}</span>
                <span className="relative z-10 shrink-0 text-[11.5px] text-muted-foreground">{item.sectionLabel}</span>
              </button>
            </Row>;
          })}
        </AnimatePresence>
      </ul> : <div role="status" aria-live="polite" className="px-3 py-4 text-center text-[13px] leading-5 text-muted-foreground">
        {t("common.noMatches")}
      </div>}
    </div>
  </m.div>;
  const expandInput = motionAllowed && !mobile;
  const clearHidden = { opacity: 0, scale: 0.7 };
  const searchInputRow = <m.div initial={expandInput ? { width: 36, opacity: 0.75 } : false}
    animate={expandInput ? { width: "100%", opacity: 1 } : undefined} transition={MOTION_SPRINGS.smooth}
    className="flex h-9 w-full items-center gap-2 overflow-hidden rounded-xl bg-foreground/[0.045] px-2.5 dark:bg-white/[0.06]">
    <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
    <input ref={inputRef} type="text" role="combobox" aria-autocomplete="list" aria-expanded={hasMatches}
      aria-controls={hasMatches ? listboxId : undefined} aria-activedescendant={hasMatches ? optionId(activeIndex) : undefined}
      aria-label={triggerLabel} placeholder={t("settings.search.placeholder")} value={query} maxLength={120}
      onChange={({ currentTarget: { value } }) => { setQuery(value); if (!composing.current || !value) setCommittedQuery(value); }}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={e => { composing.current = false; setCommittedQuery(e.currentTarget.value); }}
      onKeyDown={handleKeyDown} onBlur={() => { if (mobile) composing.current = false; else changeOpen(false); }}
      className="touch-text-input h-full min-w-0 flex-1 bg-transparent text-ui text-foreground placeholder:text-muted-foreground/70 focus:[outline:0]" />
    <AnimatePresence initial={false}>
      {query && <m.button key="clear" type="button" tabIndex={-1} aria-label={t("common.clearSearch")}
        initial={motionAllowed ? clearHidden : false} animate={motionAllowed ? { opacity: 1, scale: 1 } : undefined}
        exit={motionAllowed ? clearHidden : undefined} transition={MOTION_SPRINGS.snappy}
        onMouseDown={preventDefault} onClick={() => { clearQuery(); focusInput(); }}
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground">
        <X className="h-3 w-3" aria-hidden />
      </m.button>}
    </AnimatePresence>
  </m.div>;
  const collapsed = { opacity: 0, height: 0 };
  const preventDesktopBlur = mobile ? undefined : preventDefault;
  return <Popover open={mobile ? expanded : showResults} onOpenChange={mobile ? changeOpen : undefined}>
    {mobile ? <PopoverTrigger asChild>{iconTrigger}</PopoverTrigger> : <PopoverAnchor asChild>{searchInputRow}</PopoverAnchor>}
    <PopoverContent side="bottom" align={mobile ? "end" : "start"} sideOffset={6} collisionPadding={12}
      onOpenAutoFocus={e => { e.preventDefault(); if (mobile) focusInput(); }}
      onCloseAutoFocus={e => { if (!mobile || jumping.current) e.preventDefault(); if (mobile) jumping.current = false; }}
      onInteractOutside={preventDesktopBlur} onMouseDown={preventDesktopBlur}
      className={cn("w-60 overflow-hidden", mobile ? "p-1.5" : "p-0")}>
      {mobile ? <>
        {searchInputRow}
        <AnimatePresence initial={false}>
          {showResults && <m.div key="mobile-results" className="mt-1 overflow-hidden"
            initial={motionAllowed ? collapsed : false} animate={motionAllowed ? { opacity: 1, height: "auto" } : undefined}
            exit={motionAllowed ? collapsed : undefined} transition={HEIGHT_SPRING}>
            {resultsList}
          </m.div>}
        </AnimatePresence>
      </> : resultsList}
    </PopoverContent>
  </Popover>;
}
interface SettingsSidebarProps {
  searchItems?: readonly SettingsSearchItem[];
  onSelectSearchDestination?: (destination: SettingsSearchDestination) => void; onSearchEnglishLoaded?: () => void;
  activeSection: SettingsSectionKey; onSelectSection: (section: SettingsSectionKey) => void;
  onBackToChat: () => void; onLogout?: () => void; onStopInstance?: (trigger: HTMLButtonElement) => void;
  stopDisabled?: boolean; hostChromeInset?: boolean; onRestart?: () => void; isRestarting?: boolean;
  restartPending?: boolean; isNativeHost?: boolean; hideHostSwitcher?: boolean; hideBackButton?: boolean;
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
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const activeNavItemRef = useRef<HTMLButtonElement>(null);
  const navSection = sectionGroup(props.activeSection);
  const navLabel = t("settings.sidebar.ariaLabel");
  const sections = SETTINGS_NAV_ITEMS.map(({ key, icon, fallback }) => ({
    key, icon, active: key === navSection, label: t(`settings.nav.${key}`, { defaultValue: fallback }),
  }));
  const items = sections.map(({ key, icon: Icon, active, label }) => {
    const select = () => props.onSelectSection(key);
    const current = active ? "page" : undefined;
    return mobile ? <DropdownMenuItem key={key} aria-current={current} onSelect={select}
        className={cn(MENU_ROW, active ? "bg-sidebar-accent text-foreground" : "text-sidebar-content")}>
        <Icon aria-hidden /><span className="min-w-0 flex-1 truncate">{label}</span>{active && <Check aria-hidden />}
      </DropdownMenuItem> : <button key={key} type="button" ref={active ? activeNavItemRef : undefined} aria-current={current} onClick={select}
        className={cn(SIDEBAR_ROW, SIDEBAR_SELECTION_ITEM_CLASS,
          active ? "text-sidebar-accent-foreground" : "hover-action text-sidebar-content")}>
        <Icon className="h-4 w-4 shrink-0" aria-hidden /><span className="truncate">{label}</span><HoverChevron className="ms-auto" />
      </button>;
  });
  const search = props.searchItems && props.onSelectSearchDestination && <SettingsSidebarSearch mobile={mobile} searchItems={props.searchItems}
      onSelectSearchDestination={props.onSelectSearchDestination} onSearchEnglishLoaded={props.onSearchEnglishLoaded} />;
  const switcher = !props.hideHostSwitcher && hostNavigation && (mobile ? <HostSwitcher collapsed /> : <HostSwitcher className={SIDEBAR_ROW} />);
  const backProps = { onClick: props.onBackToChat, "aria-label": t("settings.backToChat"), children: <ChevronLeft className="h-4 w-4" aria-hidden /> };
  const restartLabel = isRestarting ? t(props.isNativeHost ? "app.system.restartingEngine" : "app.system.restarting") : t("app.system.restartAction");
  const pending = restartPending && !isRestarting;
  const restartTone = pending ? "text-orange-600 hover:text-orange-700 dark:text-orange-400 dark:hover:text-orange-300"
    : mobile ? "text-muted-foreground hover:text-foreground" : "text-sidebar-content hover:text-foreground";
  const restartIcon = isRestarting ? <LoadingRing className="h-4 w-4" /> : <RestartIcon className="h-4 w-4" aria-hidden />;
  const afterClose = (run: () => void) => () => { setOpen(false); run(); };
  function action(icon: ReactNode, label: string, run: () => void, options: {
    disabled?: boolean; kind: "restart" | "stop" | "logout"; onClick?: MouseEventHandler<HTMLButtonElement>;
  }) {
    const { disabled, kind, onClick } = options;
    const restart = kind === "restart";
    if (mobile) {
      const destructive = cn(kind === "stop" ? "text-sidebar-content" : DESTRUCTIVE_HOVER, DESTRUCTIVE_FOCUS);
      return <DropdownMenuItem disabled={disabled} onSelect={afterClose(run)} className={cn(MENU_ROW, restart ? restartTone : destructive)}>
        {icon}{restart ? label : <span>{label}</span>}
      </DropdownMenuItem>;
    }
    const tone = restart ? cn("settings-hover", pending && "settings-restart-pending", restartTone) : DESTRUCTIVE_HOVER;
    return <Button type="button" variant="ghost" disabled={disabled} onClick={onClick ?? run}
      aria-describedby={restart && restartPending ? "settings-restart-status" : undefined} className={cn(SIDEBAR_ROW, tone)}>
      {icon}<span>{label}</span>
    </Button>;
  }
  const actions = (onRestart || onStopInstance || onLogout) && <>
    {mobile && <DropdownMenuSeparator />}
    {onRestart && action(restartIcon, restartLabel, onRestart, { kind: "restart", disabled: isRestarting })}
    {onStopInstance && action(<StopIcon className="h-4 w-4" aria-hidden />, t("app.system.stopInstance"), () => {
      if (menuTrigger.current) onStopInstance(menuTrigger.current);
    }, { kind: "stop", disabled: props.stopDisabled, onClick: e => onStopInstance(e.currentTarget) })}
    {onLogout && action(<LogOut className="h-4 w-4" aria-hidden />, t("app.account.logout"), onLogout, { kind: "logout" })}
  </>;
  if (!mobile) {
    return <aside className={cn(
      "flex w-full shrink-0 select-none flex-col bg-settings-canvas px-[var(--page-gutter)] pb-2 lg:sticky lg:top-0 lg:w-48 lg:px-0 lg:pb-10",
      props.hostChromeInset ? "pt-10 lg:pt-[4.75rem]" : "pt-4 lg:pt-10",
    )}>
      {(!props.hideBackButton || search) && <div className="mb-2 flex items-center gap-1 lg:mb-2.5">
        {!props.hideBackButton && <button type="button" {...backProps} className={cn(SIDEBAR_ICON_BUTTON, "text-ui", props.hostChromeInset && "-ml-1")} />}
        {search}
      </div>}
      <nav aria-label={navLabel} className="w-full">
        <SidebarSelectionHighlight targetRef={activeNavItemRef} activeId={navSection} scope="settings"
          highlightClassName="settings-current-indicator bg-sidebar-accent-foreground"
          className="relative hidden space-y-1 lg:block">{items}</SidebarSelectionHighlight>
      </nav>
      <div className="mt-4 grid gap-1 border-t border-border/35 pt-4 dark:border-white/[0.06]">{actions}{switcher}</div>
    </aside>;
  }
  const activeLabel = (sections.find(i => i.active) ?? sections[0]).label;
  return <aside className={cn("shrink-0 bg-settings-canvas", props.hostChromeInset ? "pt-10" : "pt-[env(safe-area-inset-top)]")}>
    <div className={cn("grid h-11 items-center px-[var(--page-gutter)]", search && switcher
      ? "grid-cols-[4.75rem_minmax(0,1fr)_4.75rem] [@media(pointer:coarse)]:grid-cols-[5.75rem_minmax(0,1fr)_5.75rem]"
      : "grid-cols-[2.25rem_minmax(0,1fr)_2.25rem] [@media(pointer:coarse)]:grid-cols-[2.75rem_minmax(0,1fr)_2.75rem]")}>
      {props.hideBackButton ? <span aria-hidden /> : <Button size="icon" type="button" variant="ghost" {...backProps} className="h-9 w-9 rounded-xl p-0 text-sidebar-content" />}
      <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenuTrigger asChild>
          <Button ref={menuTrigger} type="button" variant="ghost" aria-label={`${t("settings.sidebar.title")}: ${activeLabel}`}
            className="h-9 min-w-0 max-w-full justify-self-center gap-1.5 px-2.5 text-control-label">
            <span className="truncate">{activeLabel}</span>
            <ChevronDown className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none", open && "rotate-180")} aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="bottom" align="center" sideOffset={6} collisionPadding={12} aria-label={navLabel} aria-labelledby={undefined}
          className="w-60 max-w-[calc(100vw-1.5rem)] data-[state=open]:slide-in-from-top-1 data-[state=closed]:slide-out-to-top-1 data-[state=open]:duration-150 data-[state=closed]:duration-100 motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none">
          {items}{actions}
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="flex items-center justify-end gap-1">{search}{switcher}</div>
    </div>
    {onRestart && (restartPending || isRestarting) && <ToastViewport surface="settings-restart">
      <PersistentToast statusId="settings-restart-status" tone="success"
        icon={isRestarting ? restartIcon : RestartIcon}
        iconClassName={isRestarting ? undefined : "text-orange-600 dark:text-orange-400"}
        message={isRestarting ? restartLabel : t("settings.status.savedRestartApply")}
        action={{ label: restartLabel, disabled: isRestarting, run: afterClose(onRestart) }} />
    </ToastViewport>}
  </aside>;
}
