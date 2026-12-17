import {
  type CompositionEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AnimatePresence, motion } from "motion/react";
import { useTranslation } from "react-i18next";

import type {
  SettingsSearchDestination,
  SettingsSearchItem,
} from "@/components/settings/settings-search-index";
import { matchSettingsSearchItems } from "@/components/settings/settings-search-index";
import { MOTION_EASE, MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Search, X } from "@/icons";
import { loadLocaleResources } from "@/i18n";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";

const HEIGHT_SPRING = {
  type: "spring",
  stiffness: 460,
  damping: 38,
  mass: 0.8,
} as const;

const ITEM_ENTER_TRANSITION = {
  duration: 0.15,
  ease: MOTION_EASE,
} as const;

const ITEM_EXIT_TRANSITION = {
  duration: 0.11,
  ease: MOTION_EASE,
} as const;

interface SettingsSidebarSearchProps {
  items: readonly SettingsSearchItem[];
  onSelect: (destination: SettingsSearchDestination) => void;
  onEnglishLoaded?: () => void;
  mobile?: boolean;
}

export function SettingsSidebarSearch({
  items,
  onSelect,
  onEnglishLoaded,
  mobile = false,
}: SettingsSidebarSearchProps) {
  const { t, i18n } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const pillId = useId();
  const listboxId = `${pillId}-listbox`;
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const [committedQuery, setCommittedQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [listHeight, setListHeight] = useState<number | null>(null);

  const composingRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listMeasureRef = useRef<HTMLUListElement | null>(null);
  const optionRefs = useRef(new Map<string, HTMLButtonElement>());
  const keyboardNavRef = useRef(false);
  const jumpingRef = useRef(false);

  const locale = i18n.resolvedLanguage ?? i18n.language ?? "en";

  useEffect(() => {
    if (!expanded) return;
    if (!mobile) inputRef.current?.focus({ preventScroll: true });
    if (locale !== "en" && !i18n.hasResourceBundle("en", "common")) {
      void loadLocaleResources("en")
        .then(() => onEnglishLoaded?.())
        .catch(() => {});
    }
  }, [expanded, i18n, locale, mobile, onEnglishLoaded]);

  const matches = useMemo(
    () => (expanded ? matchSettingsSearchItems(items, committedQuery) : []),
    [committedQuery, expanded, items],
  );
  const hasMatches = expanded && committedQuery.trim().length > 0 && matches.length > 0;

  const activeIndex = useMemo(() => {
    if (matches.length === 0) return -1;
    if (!activeId) return 0;
    const idx = matches.findIndex((item) => item.id === activeId);
    return idx >= 0 ? idx : 0;
  }, [activeId, matches]);

  const optionId = (index: number) => `${pillId}-option-${index}`;
  const activeDescendantId = hasMatches && activeIndex >= 0 ? optionId(activeIndex) : undefined;

  useEffect(() => {
    if (!hasMatches || activeIndex < 0 || !keyboardNavRef.current) return;
    keyboardNavRef.current = false;
    const activeItem = matches[activeIndex];
    if (!activeItem) return;
    optionRefs.current.get(activeItem.id)?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, hasMatches, matches]);

  // Measure the inner list height so the floating popup container smoothly springs
  // between heights as results narrow or expand during typing.
  useLayoutEffect(() => {
    if (!hasMatches) {
      setListHeight(null);
      return;
    }
    const node = listMeasureRef.current;
    if (!node) return;
    const updateHeight = () => {
      const next = node.offsetHeight;
      if (next > 0) setListHeight(next);
    };
    updateHeight();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateHeight);
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMatches, matches]);

  const close = (restoreTriggerFocus = false) => {
    composingRef.current = false;
    setExpanded(false);
    setQuery("");
    setCommittedQuery("");
    setActiveId(null);
    setListHeight(null);
    if (restoreTriggerFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
    }
  };

  const choose = (item: SettingsSearchItem) => {
    jumpingRef.current = true;
    close(false);
    onSelect({
      section: item.section,
      targetId: item.targetId,
      fallbackTargetId: item.fallbackTargetId,
      featureDialog: item.featureDialog,
      openAdvanced: item.openAdvanced,
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (!matches.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = matches[(activeIndex + 1) % matches.length];
      if (next) {
        keyboardNavRef.current = true;
        setActiveId(next.id);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const next = matches[(activeIndex - 1 + matches.length) % matches.length];
      if (next) {
        keyboardNavRef.current = true;
        setActiveId(next.id);
      }
    } else if (event.key === "Enter" && matches[activeIndex]) {
      event.preventDefault();
      choose(matches[activeIndex]);
    }
  };

  const triggerLabel = t("settings.search.trigger");
  const placeholder = t("settings.search.placeholder");

  const resultsList = (
    <motion.div
      initial={false}
      animate={
        motionAllowed && listHeight !== null
          ? { height: listHeight }
          : undefined
      }
      transition={HEIGHT_SPRING}
      className="overflow-hidden"
    >
      <ul
        ref={listMeasureRef}
        id={listboxId}
        role="listbox"
        aria-label={triggerLabel}
        className="relative max-h-64 overflow-y-auto p-1"
      >
        <Scrollbar compact />
        <AnimatePresence initial={false} mode="popLayout">
          {matches.map((item, index) => {
            const active = index === activeIndex;
            const rowContent = (
              <button
                ref={(node) => {
                  if (node) optionRefs.current.set(item.id, node);
                  else optionRefs.current.delete(item.id);
                }}
                id={optionId(index)}
                type="button"
                role="option"
                aria-selected={active}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => {
                  keyboardNavRef.current = false;
                  setActiveId(item.id);
                }}
                onClick={() => choose(item)}
                className={cn(
                  "relative flex h-8 w-full items-center justify-between gap-3 rounded-lg px-2.5 text-left text-[13px] leading-5 transition-colors",
                  active
                    ? "text-foreground"
                    : "text-foreground/88 hover:text-foreground",
                  !motionAllowed && active && "bg-sidebar-accent",
                )}
              >
                {motionAllowed && active ? (
                  <motion.span
                    layoutId={`settings-search-pill-${pillId}`}
                    aria-hidden
                    transition={MOTION_SPRINGS.snappy}
                    className="pointer-events-none absolute inset-0 rounded-lg bg-sidebar-accent"
                  />
                ) : null}
                <span className="relative z-10 min-w-0 truncate">{item.title}</span>
                <span className="relative z-10 shrink-0 text-[11.5px] text-muted-foreground">
                  {item.sectionLabel}
                </span>
              </button>
            );

            if (!motionAllowed) {
              return <li key={item.id} role="none">{rowContent}</li>;
            }

            return (
              <motion.li
                key={item.id}
                role="none"
                layout="position"
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0, transition: ITEM_ENTER_TRANSITION }}
                exit={{ opacity: 0, scale: 0.98, transition: ITEM_EXIT_TRANSITION }}
                transition={{ layout: MOTION_SPRINGS.smooth }}
              >
                {rowContent}
              </motion.li>
            );
          })}
        </AnimatePresence>
      </ul>
    </motion.div>
  );

  const updateQuery = (nextValue: string) => {
    setQuery(nextValue);
    if (!composingRef.current) {
      setCommittedQuery(nextValue);
    } else if (!nextValue) {
      setCommittedQuery("");
    }
  };

  const handleCompositionStart = () => {
    composingRef.current = true;
  };

  const handleCompositionEnd = (event: CompositionEvent<HTMLInputElement>) => {
    composingRef.current = false;
    setCommittedQuery(event.currentTarget.value);
  };

  const searchInputRow = (
    <motion.div
      initial={motionAllowed && !mobile ? { width: 36, opacity: 0.75 } : false}
      animate={motionAllowed && !mobile ? { width: "100%", opacity: 1 } : undefined}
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
        aria-activedescendant={activeDescendantId}
        aria-label={triggerLabel}
        placeholder={placeholder}
        value={query}
        maxLength={120}
        onChange={(event) => updateQuery(event.target.value)}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onKeyDown={handleKeyDown}
        onBlur={() => {
          composingRef.current = false;
          if (!mobile) close(false);
        }}
        className="touch-text-input h-full min-w-0 flex-1 bg-transparent text-ui text-foreground placeholder:text-muted-foreground/70 focus:[outline:0]"
      />
      <AnimatePresence initial={false}>
        {query ? (
          <motion.button
            key="clear"
            type="button"
            tabIndex={-1}
            aria-label={t("common.clearSearch")}
            initial={motionAllowed ? { opacity: 0, scale: 0.7 } : false}
            animate={motionAllowed ? { opacity: 1, scale: 1 } : undefined}
            exit={motionAllowed ? { opacity: 0, scale: 0.7 } : undefined}
            transition={MOTION_SPRINGS.snappy}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setQuery("");
              setCommittedQuery("");
              setActiveId(null);
              inputRef.current?.focus({ preventScroll: true });
            }}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
          >
            <X className="h-3 w-3" aria-hidden />
          </motion.button>
        ) : null}
      </AnimatePresence>
    </motion.div>
  );

  const iconTrigger = (
    <button
      ref={triggerRef}
      type="button"
      onClick={mobile ? undefined : () => setExpanded(true)}
      aria-label={triggerLabel}
      className="touch-target inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-sidebar-content transition-colors duration-150 motion-reduce:transition-none settings-hover hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <Search className="h-4 w-4" aria-hidden />
    </button>
  );

  if (mobile) {
    return (
      <Popover
        open={expanded}
        onOpenChange={(next) => {
          if (next) setExpanded(true);
          else close(false);
        }}
      >
        <PopoverTrigger asChild>{iconTrigger}</PopoverTrigger>
        <PopoverContent
          side="bottom"
          align="end"
          sideOffset={6}
          collisionPadding={12}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            inputRef.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            if (jumpingRef.current) {
              event.preventDefault();
              jumpingRef.current = false;
            }
          }}
          className="w-60 overflow-hidden p-1.5"
        >
          {searchInputRow}
          <AnimatePresence initial={false}>
            {hasMatches ? (
              <motion.div
                key="mobile-results"
                initial={motionAllowed ? { opacity: 0, height: 0 } : false}
                animate={motionAllowed ? { opacity: 1, height: "auto" } : undefined}
                exit={motionAllowed ? { opacity: 0, height: 0 } : undefined}
                transition={HEIGHT_SPRING}
                className="mt-1 overflow-hidden"
              >
                {resultsList}
              </motion.div>
            ) : null}
          </AnimatePresence>
        </PopoverContent>
      </Popover>
    );
  }

  if (!expanded) {
    return iconTrigger;
  }

  return (
    <Popover open={hasMatches}>
      <PopoverAnchor asChild>{searchInputRow}</PopoverAnchor>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        collisionPadding={12}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        onMouseDown={(event) => event.preventDefault()}
        className="w-60 overflow-hidden p-0"
      >
        {resultsList}
      </PopoverContent>
    </Popover>
  );
}
