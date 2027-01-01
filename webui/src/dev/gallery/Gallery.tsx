import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LazyMotion, MotionConfig } from "motion/react";

import { loadMotionFeatures } from "@/components/ui/motion-primitives";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PersistentToast, ToastProvider, ToastViewport } from "@/components/ui/toast";
import { ThemeProvider, useTheme } from "@/hooks/useTheme";
import {
  AppearanceIcon,
  AppsIcon,
  ChevronDown,
  Eye,
  FileCode2,
  PanelLeft,
  RefreshCw,
  SearchIcon,
  X,
} from "@/icons";
import { foundationExamples } from "./foundations";
import { sharedExamples } from "./shared-views";
import { settingsExamples } from "./settings";
import { providerExamples } from "./providers";
import { conversationExamples } from "./conversation";
import { shellExamples } from "./shell";
import { standaloneExamples } from "./standalone";
import { remoteExamples } from "./remote";
import { contentExamples } from "./content";
import { runtimeSettingsExamples } from "./runtime-settings";
import { channelExamples, withChannelEntries } from "./channels";
import { feishuWhatsAppChannelExamples } from "./channels-feishu-whatsapp";
import { linearChannelExamples } from "./channels-linear";
import { qqChannelExamples } from "./channels-qq";
import { weixinChannelExamples } from "./channels-weixin";
import { galleryInventoryUrl, type ComponentSource } from "./inventory";
import { useGalleryTranslation } from "./i18n";
import { GalleryTopbar, type GalleryStyle } from "./GalleryTopbar";
import { GalleryLibraryGrid, type LibraryFilterOption } from "./GalleryLibraryGrid";
import { GalleryDetailView } from "./GalleryDetailView";
import { GallerySidebarTree } from "./GallerySidebarTree";
import {
  DOMAIN_ORDER,
  DOMAIN_SUBCATEGORIES,
  TAXONOMY_SEARCH_KEYWORDS,
  classifyComponent,
  domainFilterKey,
  formatModuleLeafName,
  matchesTaxonomyFilter,
  normalizeFilterKey,
  subcategoryFilterKey,
} from "./taxonomy";

export const examples = [
  ...foundationExamples,
  ...sharedExamples,
  ...settingsExamples,
  ...providerExamples,
  ...conversationExamples,
  ...shellExamples,
  ...standaloneExamples,
  ...remoteExamples,
  ...contentExamples,
  ...runtimeSettingsExamples,
  ...channelExamples,
  ...withChannelEntries([
    ...feishuWhatsAppChannelExamples,
    ...linearChannelExamples,
    ...qqChannelExamples,
    ...weixinChannelExamples,
  ]),
];

const examplesByPath = new Map(
  examples.flatMap((example) => example.files.map((file) => [file, example] as const)),
);

const styleLabelKeys: Record<GalleryStyle, string> = {
  clean: "ui.styleClean",
  paper: "ui.stylePaper",
  sunset: "ui.styleSunset",
};

const GALLERY_STYLE_KEY = "nanobot.gallery.style";

function readInitialStyle(): GalleryStyle {
  try {
    const raw = window.localStorage.getItem(GALLERY_STYLE_KEY);
    if (raw === "paper" || raw === "sunset") return raw;
  } catch {
    // Ignore storage read errors.
  }
  return "clean";
}

function selectedPath(): string | null {
  const hash = window.location.hash.slice(1);
  if (!hash) return null;
  return new URLSearchParams(hash).get("component");
}

export function Gallery() {
  const { theme, setTheme } = useTheme();
  const { t } = useGalleryTranslation();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const rootScrollRef = useRef<HTMLDivElement>(null);

  const [inventory, setInventory] = useState<ComponentSource[]>([]);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("All");
  const [selected, setSelected] = useState<string | null>(selectedPath);
  const [view, setView] = useState<"previews" | "all">(() => {
    const initial = selectedPath();
    return !initial || examplesByPath.has(initial) ? "previews" : "all";
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [galleryStyle, setGalleryStyle] = useState<GalleryStyle>(readInitialStyle);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    void fetch(galleryInventoryUrl(), { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Inventory request failed: ${response.status}`);
        const data: ComponentSource[] = await response.json();
        setInventory(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [reload]);

  useEffect(() => {
    const syncFromHash = () => {
      const next = selectedPath();
      setSelected(next);
      if (next && !examplesByPath.has(next)) setView("all");
    };
    window.addEventListener("hashchange", syncFromHash);
    window.addEventListener("popstate", syncFromHash);
    return () => {
      window.removeEventListener("hashchange", syncFromHash);
      window.removeEventListener("popstate", syncFromHash);
    };
  }, []);

  useEffect(() => {
    document.title = t("ui.pageTitle");
  }, [t]);

  useEffect(() => {
    const root = document.documentElement;
    if (galleryStyle === "clean") {
      delete root.dataset.themeStyle;
    } else {
      root.dataset.themeStyle = galleryStyle;
    }
    try {
      window.localStorage.setItem(GALLERY_STYLE_KEY, galleryStyle);
    } catch {
      // Ignore storage write errors.
    }
    return () => {
      delete root.dataset.themeStyle;
    };
  }, [galleryStyle]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSidebarCollapsed(false);
        requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const navigateToComponent = useCallback((path: string) => {
    const nextHash = `#${new URLSearchParams({ component: path }).toString()}`;
    if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
    setSelected(path);
    if (!examplesByPath.has(path)) setView("all");
    rootScrollRef.current?.scrollTo({ top: 0 });
  }, []);

  const navigateToLibrary = useCallback((targetFilter?: string) => {
    if (window.location.hash) {
      window.history.pushState(null, "", `${window.location.pathname}${window.location.search}`);
    }
    setSelected(null);
    if (targetFilter !== undefined) setGroup(normalizeFilterKey(targetFilter));
    rootScrollRef.current?.scrollTo({ top: 0 });
  }, []);

  const exampleTitle = useCallback(
    (example: (typeof examples)[number]) => t(example.title, example.titleValues),
    [t],
  );

  const filterLabel = useCallback(
    (rawFilter: string): string => {
      const normalized = normalizeFilterKey(rawFilter);
      if (normalized === "All") return t("ui.groups.all");
      if (normalized.startsWith("domain:")) {
        return t(`ui.taxonomy.domains.${normalized.slice("domain:".length)}`);
      }
      if (normalized.startsWith("sub:")) {
        return t(`ui.taxonomy.subs.${normalized.slice("sub:".length)}`);
      }
      return t("ui.groups.all");
    },
    [t],
  );

  const itemCategoryBadge = useCallback(
    (item: ComponentSource): string => {
      const { subcategory } = classifyComponent(item);
      return t(`ui.taxonomy.subs.${subcategory}`);
    },
    [t],
  );

  const inventoryByPath = useMemo(
    () => new Map(inventory.map((item) => [item.path, item] as const)),
    [inventory],
  );

  const previewCount = useMemo(
    () => inventory.filter((item) => examplesByPath.has(item.path)).length,
    [inventory],
  );

  const browsable = useMemo(
    () => (view === "previews" ? inventory.filter((item) => examplesByPath.has(item.path)) : inventory),
    [inventory, view],
  );

  const filterOptions = useMemo<LibraryFilterOption[]>(() => {
    const countCards = (targetFilter: string) => {
      const seen = new Set<(typeof examples)[number]>();
      let count = 0;
      for (const item of browsable) {
        if (!matchesTaxonomyFilter(item, targetFilter)) continue;
        const ex = examplesByPath.get(item.path);
        if (ex) {
          if (seen.has(ex)) continue;
          seen.add(ex);
          count += 1;
        } else if (view === "all") {
          count += 1;
        }
      }
      return count;
    };

    const options: LibraryFilterOption[] = [
      { value: "All", label: filterLabel("All"), count: countCards("All"), kind: "all" },
    ];
    for (const domain of DOMAIN_ORDER) {
      const dKey = domainFilterKey(domain);
      const dCount = countCards(dKey);
      if (dCount === 0) continue;
      options.push({ value: dKey, label: filterLabel(dKey), count: dCount, kind: "domain" });
      for (const sub of DOMAIN_SUBCATEGORIES[domain]) {
        const sKey = subcategoryFilterKey(sub);
        const sCount = countCards(sKey);
        if (sCount > 0) {
          options.push({ value: sKey, label: filterLabel(sKey), count: sCount, kind: "sub" });
        }
      }
    }
    return options;
  }, [browsable, filterLabel, view]);

  const search = query.trim().toLowerCase();

  // Sidebar items filter by search query (keeping full taxonomy browsable while filtering the grid).
  const searchMatched = useMemo(() => {
    if (!search) return browsable;
    return browsable.filter((item) => {
      const ex = examplesByPath.get(item.path);
      const { domain, subcategory } = classifyComponent(item);
      const haystack = [
        item.path,
        formatModuleLeafName(item),
        item.exports.join(" "),
        ex ? exampleTitle(ex) : "",
        ex ? t(ex.description) : "",
        t(`ui.taxonomy.domains.${domain}`),
        t(`ui.taxonomy.subs.${subcategory}`),
        TAXONOMY_SEARCH_KEYWORDS[domain],
        TAXONOMY_SEARCH_KEYWORDS[subcategory],
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(search);
    });
  }, [browsable, exampleTitle, search, t]);

  const filtered = useMemo(() => {
    return searchMatched
      .filter((item) => matchesTaxonomyFilter(item, group))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [group, searchMatched]);

  const current = selected ? (browsable.find((item) => item.path === selected) ?? inventoryByPath.get(selected)) : undefined;
  const currentExample = current ? examplesByPath.get(current.path) : undefined;
  const relatedExamples = useMemo(() => {
    if (!current || currentExample) return [];
    return examples.filter((item) =>
      item.files.some(
        (file) =>
          current.usedBy.includes(file) ||
          inventoryByPath.get(file)?.usedBy.includes(current.path),
      ),
    );
  }, [current, currentExample, inventoryByPath]);

  const currentIndex = current ? filtered.findIndex((item) => item.path === current.path) : -1;
  const previousItem = currentIndex > 0 ? filtered[currentIndex - 1] : undefined;
  const nextItem = currentIndex >= 0 && currentIndex < filtered.length - 1 ? filtered[currentIndex + 1] : undefined;

  const handleViewChange = (next: "previews" | "all") => {
    setView(next);
    setGroup("All");
    if (next === "previews" && selected && !examplesByPath.has(selected)) {
      const first = inventory.find((item) => examplesByPath.has(item.path));
      if (first) navigateToComponent(first.path);
    }
  };

  const handleSidebarFilterSelect = useCallback(
    (nextFilter: string) => {
      navigateToLibrary(nextFilter);
    },
    [navigateToLibrary],
  );

  return (
    <LazyMotion features={loadMotionFeatures}>
      <MotionConfig reducedMotion="user">
        <ThemeProvider theme={theme}>
          <ToastProvider>
            <ToastViewport>
              {error ? <PersistentToast tone="error" message={t("ui.inventoryFailure")} /> : null}
            </ToastViewport>
            <div ref={rootScrollRef} className="component-gallery-root">
              <div className="component-gallery" data-sidebar-collapsed={sidebarCollapsed ? "true" : "false"}>
                {!sidebarCollapsed ? (
                  <aside className="gallery-sidebar" aria-label={t("ui.navigation")}>
                    <div className="gallery-sidebar-head">
                      <button
                        type="button"
                        className="gallery-brand-btn focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => navigateToLibrary("All")}
                      >
                        <img src="/brand/nanobot_mark.svg" alt="" className="h-4 w-4 select-none" draggable={false} />
                        <span>nanobot</span>
                      </button>
                      <button
                        type="button"
                        className="gallery-icon-btn focus-visible:ring-2 focus-visible:ring-ring"
                        aria-label={t("ui.toggleSidebar")}
                        title={t("ui.toggleSidebar")}
                        onClick={() => setSidebarCollapsed(true)}
                      >
                        <PanelLeft className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>

                    <div className="gallery-sidebar-search">
                      <label className="gallery-search-field">
                        <SearchIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <input
                          ref={searchInputRef}
                          type="search"
                          aria-label={t("ui.search")}
                          placeholder={t("ui.searchPlaceholder")}
                          value={query}
                          onChange={(event) => setQuery(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Escape" && query) {
                              event.preventDefault();
                              setQuery("");
                            }
                          }}
                        />
                        {query ? (
                          <button
                            type="button"
                            className="gallery-search-clear focus-visible:ring-2 focus-visible:ring-ring"
                            aria-label={t("ui.clearSearch")}
                            onClick={() => {
                              setQuery("");
                              searchInputRef.current?.focus();
                            }}
                          >
                            <X className="h-3 w-3" aria-hidden="true" />
                          </button>
                        ) : (
                          <span className="gallery-kbd-group" aria-hidden="true">
                            <kbd className="gallery-kbd">⌘</kbd>
                            <kbd className="gallery-kbd">K</kbd>
                          </span>
                        )}
                      </label>
                    </div>

                    <div className="gallery-sidebar-nav" role="group" aria-label={t("ui.inventoryView")}>
                      <button
                        type="button"
                        className="gallery-nav-item focus-visible:ring-2 focus-visible:ring-ring"
                        data-active={selected === null && group === "All" ? "true" : "false"}
                        onClick={() => navigateToLibrary("All")}
                      >
                        <AppsIcon className="h-4 w-4" aria-hidden="true" />
                        <span>{t("ui.library")}</span>
                      </button>
                      <button
                        type="button"
                        className="gallery-nav-item focus-visible:ring-2 focus-visible:ring-ring"
                        data-active={view === "previews" && selected !== null ? "true" : "false"}
                        aria-pressed={view === "previews"}
                        onClick={() => handleViewChange("previews")}
                      >
                        <Eye className="h-4 w-4" aria-hidden="true" />
                        <span>{t("ui.previews")}</span>
                        <span className="gallery-nav-count" aria-hidden="true">{filterOptions[0]?.count ?? previewCount}</span>
                      </button>
                      <button
                        type="button"
                        className="gallery-nav-item focus-visible:ring-2 focus-visible:ring-ring"
                        data-active={view === "all" ? "true" : "false"}
                        aria-pressed={view === "all"}
                        onClick={() => handleViewChange("all")}
                      >
                        <FileCode2 className="h-4 w-4" aria-hidden="true" />
                        <span>{t("ui.allSource")}</span>
                        <span className="gallery-nav-count" aria-hidden="true">{inventory.length}</span>
                      </button>
                    </div>

                    <div className="gallery-sidebar-sections">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            className="gallery-sidebar-picker focus-visible:ring-2 focus-visible:ring-ring"
                            aria-label={t("ui.style")}
                          >
                            <AppearanceIcon className="h-4 w-4" aria-hidden="true" />
                            <span className="gallery-sidebar-picker-name">{t("ui.style")}</span>
                            <span className="gallery-sidebar-picker-value">{t(styleLabelKeys[galleryStyle])}</span>
                            <ChevronDown className="gallery-sidebar-picker-chevron h-3 w-3" aria-hidden="true" />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="min-w-[180px]">
                          <DropdownMenuRadioGroup
                            value={galleryStyle}
                            onValueChange={(next) => {
                              if (next === "clean" || next === "paper" || next === "sunset") {
                                setGalleryStyle(next);
                              }
                            }}
                          >
                            <DropdownMenuRadioItem value="clean">{t("ui.styleClean")}</DropdownMenuRadioItem>
                            <DropdownMenuRadioItem value="paper">{t("ui.stylePaper")}</DropdownMenuRadioItem>
                            <DropdownMenuRadioItem value="sunset">{t("ui.styleSunset")}</DropdownMenuRadioItem>
                          </DropdownMenuRadioGroup>
                        </DropdownMenuContent>
                      </DropdownMenu>

                      <GallerySidebarTree
                        items={searchMatched}
                        loading={loading}
                        view={view}
                        query={query}
                        activeFilter={group}
                        selectedPath={current?.path ?? null}
                        examplesByPath={examplesByPath}
                        exampleTitle={exampleTitle}
                        onSelectFilter={handleSidebarFilterSelect}
                        onClearFilters={() => {
                          setQuery("");
                          setGroup("All");
                        }}
                        onSearchAllSource={() => {
                          setView("all");
                          setGroup("All");
                        }}
                      />
                    </div>

                    <div className="gallery-sidebar-foot">
                      <p className="sr-only" role="status">
                        {loading
                          ? t("ui.readingInventory")
                          : view === "previews"
                            ? t("ui.previewCount", { visible: filtered.length, total: previewCount })
                            : t("ui.sourceCount", {
                                visible: filtered.length,
                                total: inventory.length,
                                previews: previewCount,
                              })}
                      </p>
                      <button
                        type="button"
                        className="gallery-refresh-btn focus-visible:ring-2 focus-visible:ring-ring"
                        disabled={loading}
                        onClick={() => setReload((value) => value + 1)}
                      >
                        <RefreshCw className="h-3 w-3" aria-hidden="true" />
                        <span>{t("ui.refreshInventory")}</span>
                      </button>
                    </div>
                  </aside>
                ) : null}

                <div className="gallery-panel">
                  <GalleryTopbar
                    theme={theme}
                    onThemeChange={(next) => setTheme(next)}
                    sidebarCollapsed={sidebarCollapsed}
                    onToggleSidebar={() => setSidebarCollapsed((value) => !value)}
                    onOpenLibrary={() => navigateToLibrary("All")}
                  />

                  <main className="gallery-main">
                    {selected === null ? (
                      <GalleryLibraryGrid
                        loading={loading}
                        error={error}
                        view={view}
                        query={query}
                        group={group}
                        style={galleryStyle}
                        filtered={filtered}
                        filterOptions={filterOptions}
                        examplesByPath={examplesByPath}
                        exampleTitle={exampleTitle}
                        filterLabel={filterLabel}
                        itemCategoryBadge={itemCategoryBadge}
                        onGroupChange={(next) => setGroup(normalizeFilterKey(next))}
                        onStyleChange={setGalleryStyle}
                        onClearFilters={() => {
                          setQuery("");
                          setGroup("All");
                        }}
                        onSearchAllSource={() => {
                          setView("all");
                          setGroup("All");
                        }}
                        onOpenComponent={navigateToComponent}
                      />
                    ) : current ? (
                      <GalleryDetailView
                        current={current}
                        example={currentExample}
                        inventoryByPath={inventoryByPath}
                        relatedExamples={relatedExamples}
                        previousItem={previousItem}
                        nextItem={nextItem}
                        theme={theme}
                        style={galleryStyle}
                        onThemeChange={(next) => setTheme(next)}
                        onStyleChange={setGalleryStyle}
                        exampleTitle={exampleTitle}
                        onOpenLibrary={navigateToLibrary}
                        onOpenComponent={navigateToComponent}
                      />
                    ) : !error ? (
                      <p className="text-sm text-muted-foreground">
                        {t(loading ? "ui.loadingComponents" : "ui.noComponentFiles")}
                      </p>
                    ) : null}
                  </main>
                </div>
              </div>
            </div>
          </ToastProvider>
        </ThemeProvider>
      </MotionConfig>
    </LazyMotion>
  );
}
