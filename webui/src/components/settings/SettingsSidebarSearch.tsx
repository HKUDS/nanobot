import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, m } from "motion/react";
import { useTranslation } from "react-i18next";

import {
  matchSettingsSearchItems,
  type SettingsSearchDestination,
  type SettingsSearchItem,
} from "@/components/settings/settings-search-index";
import { moveOption } from "@/components/ui/form-control";
import { MOTION_EASE, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Scrollbar } from "@/components/ui/scrollbar";
import { Search, X } from "@/icons";
import { loadLocaleResources } from "@/i18n";
import { observeSize } from "@/lib/layout-batch";
import { cn } from "@/lib/utils";

export const SIDEBAR_ICON_BUTTON = "touch-target inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-sidebar-content transition-colors duration-150 motion-reduce:transition-none hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ring";

const HEIGHT_SPRING = { type: "spring", stiffness: 460, damping: 38, mass: 0.8 } as const;
const ITEM_MOTION = {
  layout: "position",
  initial: { opacity: 0, y: -4 },
  animate: { opacity: 1, y: 0, transition: { duration: 0.15, ease: MOTION_EASE } },
  exit: { opacity: 0, scale: 0.98, transition: { duration: 0.11, ease: MOTION_EASE } },
  transition: { layout: MOTION_SPRINGS.smooth },
} as const;

function preventDefault(event: { preventDefault(): void }) {
  event.preventDefault();
}

export interface SidebarSearchProps {
  searchItems: readonly SettingsSearchItem[];
  onSelectSearchDestination: (destination: SettingsSearchDestination) => void;
  onSearchEnglishLoaded?: () => void;
}

export function SettingsSidebarSearch({
  searchItems, onSelectSearchDestination, onSearchEnglishLoaded, mobile,
}: SidebarSearchProps & { mobile: boolean }) {
  const { t, i18n } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const pillId = useId();
  const listboxId = `${pillId}-listbox`;
  const optionId = (index: number) => `${pillId}-option-${index}`;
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
  const matches = useMemo(() => expanded ? matchSettingsSearchItems(searchItems, committedQuery) : [],
    [committedQuery, expanded, searchItems]);
  const hasMatches = matches.length > 0;
  const showEmpty = expanded && hasQuery && !hasMatches;
  const showResults = hasMatches || showEmpty;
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
    const updateHeight = () => {
      const next = node.offsetHeight;
      if (next > 0) setListHeight(next);
    };
    updateHeight();
    return observeSize(node, updateHeight);
  }, [showResults, matches]);

  function clearQuery() {
    setQuery("");
    setCommittedQuery("");
    setActiveId(null);
  }
  function changeOpen(open: boolean) {
    setExpanded(open);
    if (open) return;
    composing.current = false;
    clearQuery();
    setListHeight(null);
  }
  function choose({ section, targetId, fallbackTargetId, featureDialog, openAdvanced }: SettingsSearchItem) {
    jumping.current = true;
    changeOpen(false);
    onSelectSearchDestination({ section, targetId, fallbackTargetId, featureDialog, openAdvanced });
  }
  function activate(item: SettingsSearchItem, keyboard: boolean) {
    keyboardNav.current = keyboard;
    setActiveId(item.id);
  }
  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
    const next = moveOption(event, activeIndex, matches.length, "combobox");
    if (next !== undefined) activate(matches[next], true);
    else if (event.key === "Enter" && activeItem) {
      event.preventDefault();
      choose(activeItem);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      changeOpen(false);
      requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
    }
  }

  const triggerLabel = t("settings.search.trigger");
  const iconTrigger = (
    <button ref={triggerRef} type="button" aria-label={triggerLabel}
      onClick={mobile ? undefined : () => changeOpen(true)} className={`${SIDEBAR_ICON_BUTTON} settings-hover`}>
      <Search className="h-4 w-4" aria-hidden />
    </button>
  );
  if (!expanded && !mobile) return iconTrigger;

  const Row = motionAllowed ? m.li : "li";
  const resultsList = (
    <m.div initial={false} transition={HEIGHT_SPRING} className="overflow-hidden"
      animate={motionAllowed && listHeight !== null ? { height: listHeight } : undefined}>
      <div ref={resultsRef}>
        {hasMatches ? (
          <ul id={listboxId} role="listbox" aria-label={triggerLabel}
            className="relative max-h-64 overflow-y-auto p-1">
            <Scrollbar compact />
            <AnimatePresence initial={false} mode="popLayout">
              {matches.map((item, index) => {
                const active = index === activeIndex;
                return (
                  <Row key={item.id} role="none" {...(motionAllowed && ITEM_MOTION)}>
                    <button
                      ref={active ? activeOption : undefined}
                      id={optionId(index)}
                      type="button"
                      role="option"
                      aria-selected={active}
                      onMouseDown={preventDefault}
                      onMouseEnter={() => activate(item, false)}
                      onClick={() => choose(item)}
                      className={cn(
                        "relative flex h-8 w-full items-center justify-between gap-3 rounded-lg px-2.5 text-left text-[13px] leading-5 transition-colors",
                        active ? "text-foreground" : "text-foreground/88 hover:text-foreground",
                        !motionAllowed && active && "bg-sidebar-accent",
                      )}
                    >
                      {motionAllowed && active && (
                        <m.span aria-hidden layoutId={`settings-search-pill-${pillId}`}
                          transition={MOTION_SPRINGS.snappy}
                          className="pointer-events-none absolute inset-0 rounded-lg bg-sidebar-accent" />
                      )}
                      <span className="relative z-10 min-w-0 truncate">{item.title}</span>
                      <span className="relative z-10 shrink-0 text-[11.5px] text-muted-foreground">{item.sectionLabel}</span>
                    </button>
                  </Row>
                );
              })}
            </AnimatePresence>
          </ul>
        ) : (
          <div
            role="status"
            aria-live="polite"
            className="px-3 py-4 text-center text-[13px] leading-5 text-muted-foreground"
          >
            {t("common.noMatches")}
          </div>
        )}
      </div>
    </m.div>
  );

  const expandInput = motionAllowed && !mobile;
  const clearHidden = { opacity: 0, scale: 0.7 };
  const searchInputRow = (
    <m.div
      initial={expandInput ? { width: 36, opacity: 0.75 } : false}
      animate={expandInput ? { width: "100%", opacity: 1 } : undefined}
      transition={MOTION_SPRINGS.smooth}
      className="flex h-9 w-full items-center gap-2 overflow-hidden rounded-xl bg-foreground/[0.045] px-2.5 dark:bg-white/[0.06]"
    >
      <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={hasMatches}
        aria-controls={hasMatches ? listboxId : undefined}
        aria-activedescendant={hasMatches ? optionId(activeIndex) : undefined}
        aria-label={triggerLabel}
        placeholder={t("settings.search.placeholder")}
        value={query}
        maxLength={120}
        onChange={({ currentTarget: { value } }) => {
          setQuery(value);
          if (!composing.current || !value) setCommittedQuery(value);
        }}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={event => {
          composing.current = false;
          setCommittedQuery(event.currentTarget.value);
        }}
        onKeyDown={handleKeyDown}
        onBlur={() => {
          if (mobile) composing.current = false;
          else changeOpen(false);
        }}
        className="touch-text-input h-full min-w-0 flex-1 bg-transparent text-ui text-foreground placeholder:text-muted-foreground/70 focus:[outline:0]"
      />
      <AnimatePresence initial={false}>
        {query && (
          <m.button key="clear" type="button" tabIndex={-1} aria-label={t("common.clearSearch")}
            initial={motionAllowed ? clearHidden : false}
            animate={motionAllowed ? { opacity: 1, scale: 1 } : undefined}
            exit={motionAllowed ? clearHidden : undefined}
            transition={MOTION_SPRINGS.snappy}
            onMouseDown={preventDefault}
            onClick={() => {
              clearQuery();
              focusInput();
            }}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
          >
            <X className="h-3 w-3" aria-hidden />
          </m.button>
        )}
      </AnimatePresence>
    </m.div>
  );

  const collapsed = { opacity: 0, height: 0 };
  const preventDesktopBlur = mobile ? undefined : preventDefault;
  return (
    <Popover open={mobile ? expanded : showResults} onOpenChange={mobile ? changeOpen : undefined}>
      {mobile ? <PopoverTrigger asChild>{iconTrigger}</PopoverTrigger>
        : <PopoverAnchor asChild>{searchInputRow}</PopoverAnchor>}
      <PopoverContent
        side="bottom" align={mobile ? "end" : "start"} sideOffset={6} collisionPadding={12}
        onOpenAutoFocus={event => {
          event.preventDefault();
          if (mobile) focusInput();
        }}
        onCloseAutoFocus={event => {
          if (!mobile || jumping.current) event.preventDefault();
          if (mobile) jumping.current = false;
        }}
        onInteractOutside={preventDesktopBlur}
        onMouseDown={preventDesktopBlur}
        className={cn("w-60 overflow-hidden", mobile ? "p-1.5" : "p-0")}
      >
        {mobile ? <>
          {searchInputRow}
          <AnimatePresence initial={false}>
            {showResults && (
              <m.div key="mobile-results" className="mt-1 overflow-hidden"
                initial={motionAllowed ? collapsed : false}
                animate={motionAllowed ? { opacity: 1, height: "auto" } : undefined}
                exit={motionAllowed ? collapsed : undefined}
                transition={HEIGHT_SPRING}
              >
                {resultsList}
              </m.div>
            )}
          </AnimatePresence>
        </> : resultsList}
      </PopoverContent>
    </Popover>
  );
}
