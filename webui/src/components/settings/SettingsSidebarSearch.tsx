import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  SettingsSearchDestination,
  SettingsSearchItem,
} from "@/components/settings/settings-search-index";
import { matchSettingsSearchItems } from "@/components/settings/settings-search-index";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useSettledSearch } from "@/components/ui/search";
import { Search, X } from "@/icons";
import { loadLocaleResources } from "@/i18n";
import { cn } from "@/lib/utils";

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
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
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

  const search = useSettledSearch(query, 100);
  const matches = useMemo(
    () => (expanded ? matchSettingsSearchItems(items, search.query) : []),
    [expanded, items, search.query],
  );
  const hasMatches = !search.pending && matches.length > 0;
  const clampedIndex = matches.length === 0 ? -1 : Math.min(activeIndex, matches.length - 1);

  const close = (restoreTriggerFocus = false) => {
    setExpanded(false);
    setQuery("");
    setActiveIndex(0);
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
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (!matches.length || search.pending) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % matches.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + matches.length) % matches.length);
    } else if (event.key === "Enter" && matches[clampedIndex]) {
      event.preventDefault();
      choose(matches[clampedIndex]);
    }
  };

  const triggerLabel = t("settings.search.trigger");
  const placeholder = t("settings.search.placeholder");

  const resultsList = (
    <ul role="listbox" aria-label={triggerLabel} className="max-h-60 overflow-y-auto">
      {matches.map((item, index) => {
        const active = index === clampedIndex;
        return (
          <li key={item.id}>
            <button
              type="button"
              role="option"
              aria-selected={active}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => choose(item)}
              className={cn(
                "flex min-h-8 w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left text-[13px] leading-5 transition-colors",
                active
                  ? "bg-sidebar-accent text-foreground"
                  : "text-foreground/90 hover:bg-sidebar-accent/60",
              )}
            >
              <span className="min-w-0 truncate">{item.title}</span>
              <span className="shrink-0 text-[11.5px] text-muted-foreground">
                {item.sectionLabel}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );

  const searchInputRow = (
    <div className="flex h-9 w-full items-center gap-2 rounded-xl bg-foreground/[0.045] px-2.5 dark:bg-white/[0.06]">
      <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <input
        ref={inputRef}
        type="text"
        aria-label={triggerLabel}
        placeholder={placeholder}
        value={query}
        maxLength={120}
        {...search.inputProps}
        onChange={(event) => {
          setQuery(event.target.value);
          setActiveIndex(0);
        }}
        onKeyDown={handleKeyDown}
        onBlur={() => {
          search.inputProps.onBlur();
          if (!mobile) close(false);
        }}
        className="touch-text-input h-full min-w-0 flex-1 bg-transparent text-ui text-foreground placeholder:text-muted-foreground/70 focus:[outline:0]"
      />
      {query ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label={t("common.clearSearch")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            setQuery("");
            setActiveIndex(0);
            inputRef.current?.focus({ preventScroll: true });
          }}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
        >
          <X className="h-3 w-3" aria-hidden />
        </button>
      ) : null}
    </div>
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
          className="w-60 p-1.5"
        >
          {searchInputRow}
          {hasMatches ? <div className="mt-1">{resultsList}</div> : null}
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
        className="w-60 p-1"
      >
        {resultsList}
      </PopoverContent>
    </Popover>
  );
}
