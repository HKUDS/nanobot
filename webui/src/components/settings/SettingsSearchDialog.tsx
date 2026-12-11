import {
  AboutIcon,
  Activity,
  AdvancedIcon,
  AppearanceIcon,
  AppsIcon,
  AutomationsIcon,
  Bell,
  CapabilitiesIcon,
  ChevronRight,
  MessageCircle,
  ModelsIcon,
  OverviewIcon,
  SkillsIcon,
  SystemIcon,
  type IconComponent,
} from "@/icons";
import {
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";

import type { SettingsSectionKey } from "@/components/settings/contracts";
import {
  buildSettingsSearchItems,
  searchSettingsItems,
  type SettingsSearchDestination,
  type SettingsSearchItem,
} from "@/components/settings/settings-search-index";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DialogSearchRow,
  SearchMark,
  SearchSummary,
  useSettledSearch,
} from "@/components/ui/search";
import type { ThemePreference } from "@/hooks/useTheme";
import { loadLocaleResources } from "@/i18n";
import type { LocalPreferences } from "@/lib/local-preferences";
import type { SettingsPayload } from "@/lib/types";
import { cn } from "@/lib/utils";

const SECTION_ICONS: Partial<Record<SettingsSectionKey, IconComponent>> = {
  overview: OverviewIcon,
  usage: Activity,
  appearance: AppearanceIcon,
  notifications: Bell,
  models: ModelsIcon,
  capabilities: CapabilitiesIcon,
  image: CapabilitiesIcon,
  voice: CapabilitiesIcon,
  browser: CapabilitiesIcon,
  memory: CapabilitiesIcon,
  runtime: SystemIcon,
  advanced: AdvancedIcon,
  about: AboutIcon,
  channels: MessageCircle,
  apps: AppsIcon,
  skills: SkillsIcon,
  automations: AutomationsIcon,
};

interface SettingsSearchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onJumpSettled?: () => void;
  activeSection: SettingsSectionKey;
  settings: SettingsPayload | null;
  localPrefs: LocalPreferences;
  themePreference: ThemePreference;
  runtimeValue?: (path: string) => string | boolean;
  sandboxSupported?: boolean;
  onSelect: (destination: SettingsSearchDestination) => void;
}

export function SettingsSearchDialog({
  open,
  onOpenChange,
  onJumpSettled,
  activeSection,
  settings,
  localPrefs,
  themePreference,
  runtimeValue,
  sandboxSupported = false,
  onSelect,
}: SettingsSearchDialogProps) {
  const { t, i18n } = useTranslation();
  const [query, setQuery] = useState("");
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [englishReadyVersion, setEnglishReadyVersion] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const returnFocus = useRef<HTMLElement | null>(null);
  const jumpingRef = useRef(false);

  const locale = i18n.resolvedLanguage ?? i18n.language ?? "en";
  const hasEnglishBundle = i18n.hasResourceBundle("en", "common");

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setHighlightedId(null);
    if (listRef.current) listRef.current.scrollTop = 0;
    if (locale !== "en" && !i18n.hasResourceBundle("en", "common")) {
      void loadLocaleResources("en")
        .then(() => setEnglishReadyVersion((count) => count + 1))
        .catch(() => {});
    }
  }, [i18n, locale, open]);

  const search = useSettledSearch(query, 120);
  const highlightTerms = useMemo(
    () => search.query.trim().split(/\s+/).filter(Boolean),
    [search.query],
  );

  const allItems = useMemo(() => {
    if (!open) return [];
    const englishT =
      locale !== "en" && i18n.hasResourceBundle("en", "common")
        ? i18n.getFixedT("en", "common")
        : null;
    return buildSettingsSearchItems({
      t,
      englishT,
      locale,
      settings,
      localPrefs,
      themePreference,
      runtimeValue,
      sandboxSupported,
    });
    // englishReadyVersion triggers re-indexing once lazy English fallback finishes loading.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    englishReadyVersion,
    hasEnglishBundle,
    i18n,
    localPrefs,
    locale,
    open,
    runtimeValue,
    sandboxSupported,
    settings,
    t,
    themePreference,
  ]);

  const results = useMemo(
    () => searchSettingsItems(allItems, search.query),
    [allItems, search.query],
  );

  const highlightedIndex = useMemo(() => {
    if (results.flat.length === 0) return -1;
    if (!highlightedId) return 0;
    const found = results.flat.findIndex((item) => item.id === highlightedId);
    return found >= 0 ? found : 0;
  }, [highlightedId, results.flat]);

  const activeItem = highlightedIndex >= 0 ? results.flat[highlightedIndex] : undefined;

  const moveHighlight = (delta: number) => {
    const count = results.flat.length;
    if (count === 0) return;
    const nextIndex = ((highlightedIndex < 0 ? 0 : highlightedIndex) + delta + count) % count;
    const nextItem = results.flat[nextIndex];
    if (!nextItem) return;
    setHighlightedId(nextItem.id);
    itemRefs.current[nextItem.id]?.scrollIntoView?.({ block: "nearest" });
  };

  const handleChoose = (item: SettingsSearchItem) => {
    jumpingRef.current = true;
    onOpenChange(false);
    onSelect({
      section: item.section,
      targetId: item.targetId,
      fallbackTargetId: item.fallbackTargetId,
      featureDialog: item.featureDialog,
      openAdvanced: item.openAdvanced,
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || search.pending) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveHighlight(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveHighlight(-1);
    } else if (event.key === "Enter" && activeItem) {
      const target = event.target as HTMLElement | null;
      if (target && target !== inputRef.current && target.hasAttribute("data-settings-search-item")) {
        return;
      }
      event.preventDefault();
      handleChoose(activeItem);
    }
  };

  const groups: Array<{ key: "sections" | "settings"; label: string; items: SettingsSearchItem[] }> = [];
  if (results.flat[0]?.kind === "section") {
    if (results.sections.length > 0) {
      groups.push({ key: "sections", label: t("settings.search.sectionsGroup"), items: results.sections });
    }
    if (results.settings.length > 0) {
      groups.push({ key: "settings", label: t("settings.search.settingsGroup"), items: results.settings });
    }
  } else {
    if (results.settings.length > 0) {
      groups.push({ key: "settings", label: t("settings.search.settingsGroup"), items: results.settings });
    }
    if (results.sections.length > 0) {
      groups.push({ key: "sections", label: t("settings.search.sectionsGroup"), items: results.sections });
    }
  }

  const label = t("settings.search.trigger");
  const placeholder = t("settings.search.placeholder");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        placement="top"
        showCloseButton={false}
        {...(!open ? { inert: "" } : {})}
        onEscapeKeyDown={(event) => {
          if (event.isComposing) event.preventDefault();
        }}
        overlayClassName="bg-black/20 backdrop-blur-[2px] dark:bg-black/45"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          returnFocus.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
          inputRef.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (jumpingRef.current) {
            jumpingRef.current = false;
            onJumpSettled?.();
            return;
          }
          if (returnFocus.current?.isConnected) {
            returnFocus.current.focus({ preventScroll: true });
          }
        }}
        onKeyDown={handleKeyDown}
        className="session-search-dialog flex max-h-[min(34rem,calc(100dvh-min(11vh,5.5rem)-2rem))] w-[calc(100vw-2rem)] max-w-[40rem] flex-col gap-0 overflow-hidden border border-border/55 p-0 shadow-[0_24px_70px_-12px_rgba(15,23,42,0.22)] dark:border-white/[0.09] dark:shadow-[0_24px_70px_-12px_rgba(0,0,0,0.6)]"
      >
        <DialogTitle className="sr-only">{label}</DialogTitle>
        <DialogDescription className="sr-only">{placeholder}</DialogDescription>

        <DialogSearchRow
          inputRef={inputRef}
          label={label}
          placeholder={placeholder}
          maxLength={200}
          value={query}
          {...search.inputProps}
          hasResults={results.flat.length > 0}
          onChange={(event) => {
            setQuery(event.target.value);
            setHighlightedId(null);
            if (listRef.current) listRef.current.scrollTop = 0;
          }}
          onClear={() => {
            setQuery("");
            setHighlightedId(null);
            if (listRef.current) listRef.current.scrollTop = 0;
            inputRef.current?.focus({ preventScroll: true });
          }}
        />
        <SearchSummary
          query={search.query}
          pending={search.pending}
          count={results.flat.length}
        />

        <div
          ref={listRef}
          data-testid="settings-search-results"
          aria-busy={search.pending}
          className={cn(
            "zen-no-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2.5 pt-2",
            results.flat.length > 6 &&
              "[mask-image:linear-gradient(to_bottom,black_calc(100%-16px),transparent)]",
          )}
        >
          {results.flat.length === 0 ? (
            <p className="px-2 py-8 text-center text-ui text-muted-foreground">
              {t("settings.search.noResults")}
            </p>
          ) : (
            <div className={cn("space-y-2.5", results.flat.length > 6 && "pb-3")}>
              {groups.map((group) => (
                <section key={group.key} aria-label={group.label}>
                  <div className="px-2.5 pb-1 pt-0.5 text-[11px] font-medium tracking-wide text-muted-foreground/70">
                    {group.label}
                  </div>
                  <ul className="space-y-0.5">
                    {group.items.map((item) => {
                      const Icon = SECTION_ICONS[item.section] ?? SystemIcon;
                      const highlighted = activeItem?.id === item.id;
                      const currentSection =
                        item.kind === "section" && item.section === activeSection;
                      const showConfigPath =
                        Boolean(item.configPath) &&
                        highlightTerms.some((term) =>
                          item.pathLower.includes(term.toLocaleLowerCase()),
                        );

                      return (
                        <li key={item.id}>
                          <button
                            ref={(node) => {
                              itemRefs.current[item.id] = node;
                            }}
                            type="button"
                            data-settings-search-item={item.id}
                            disabled={search.pending}
                            aria-current={currentSection ? "page" : undefined}
                            onFocus={() => setHighlightedId(item.id)}
                            onMouseEnter={() => setHighlightedId(item.id)}
                            onClick={() => handleChoose(item)}
                            className={cn(
                              "group flex w-full min-w-0 items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors focus-visible:outline-none",
                              highlighted
                                ? "bg-foreground/[0.06] text-foreground dark:bg-white/[0.08]"
                                : "text-foreground hover:bg-foreground/[0.035] dark:hover:bg-white/[0.04]",
                            )}
                          >
                            <span
                              className={cn(
                                "grid h-8 w-8 shrink-0 place-items-center rounded-lg transition-colors",
                                highlighted
                                  ? "bg-foreground/[0.08] text-foreground dark:bg-white/[0.11]"
                                  : "bg-muted/65 text-muted-foreground group-hover:text-foreground dark:bg-white/[0.05]",
                              )}
                            >
                              <Icon className="h-4 w-4" aria-hidden />
                            </span>

                            <span className="min-w-0 flex-1">
                              <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                <span className="min-w-0 truncate text-control-label font-medium text-foreground">
                                  <SearchMark text={item.title} query={highlightTerms} />
                                </span>
                                {item.kind === "setting" ? (
                                  <span className="max-w-[14rem] shrink-0 truncate text-caption text-muted-foreground/70">
                                    <SearchMark text={item.breadcrumb} query={highlightTerms} />
                                  </span>
                                ) : null}
                                {showConfigPath && item.configPath ? (
                                  <code className="max-w-[16rem] truncate rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground dark:bg-white/[0.07]">
                                    <SearchMark text={item.configPath} query={highlightTerms} />
                                  </code>
                                ) : null}
                              </span>
                              {item.description ? (
                                <span className="mt-0.5 block w-full truncate text-caption text-muted-foreground/75">
                                  <SearchMark text={item.description} query={highlightTerms} />
                                </span>
                              ) : null}
                            </span>

                            <span className="ml-auto flex shrink-0 items-center gap-1.5">
                              {item.value ? (
                                <span className="max-w-[9.5rem] truncate rounded-full bg-foreground/[0.05] px-2.5 py-0.5 text-caption tabular-nums text-muted-foreground dark:bg-white/[0.07]">
                                  {item.value}
                                </span>
                              ) : null}
                              <ChevronRight
                                className={cn(
                                  "h-3.5 w-3.5 shrink-0 text-muted-foreground/45 transition-transform duration-150 motion-reduce:transition-none",
                                  highlighted && "translate-x-0.5 text-muted-foreground",
                                )}
                                aria-hidden
                              />
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
