import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  ActivityIcon,
  ChevronRight,
  ConversationIcon,
  FileCode2,
  Layers,
  MessageCircle,
  SettingsIcon,
  WorkspaceIcon,
  type IconComponent,
} from "@/icons";
import type { ComponentExample } from "./example";
import type { ComponentSource } from "./inventory";
import { useGalleryTranslation } from "./i18n";
import {
  DOMAIN_ORDER,
  DOMAIN_SUBCATEGORIES,
  classifyComponent,
  cleanHumanTitle,
  domainFilterKey,
  formatModuleLeafName,
  normalizeFilterKey,
  subcategoryFilterKey,
  type GalleryDomainKey,
  type GallerySubcategoryKey,
} from "./taxonomy";

const DOMAIN_ICONS: Record<GalleryDomainKey, IconComponent> = {
  agent: ActivityIcon,
  conversation: ConversationIcon,
  contentMedia: FileCode2,
  foundations: Layers,
  shellHosts: WorkspaceIcon,
  settings: SettingsIcon,
  channels: MessageCircle,
};

interface GallerySidebarTreeProps {
  items: ComponentSource[];
  loading: boolean;
  view: "previews" | "all";
  query: string;
  activeFilter: string;
  selectedPath: string | null;
  examplesByPath: Map<string, ComponentExample>;
  exampleTitle: (example: ComponentExample) => string;
  onSelectFilter: (filter: string) => void;
  onClearFilters: () => void;
  onSearchAllSource: () => void;
}

export function GallerySidebarTree({
  items,
  loading,
  view,
  query,
  activeFilter,
  selectedPath,
  examplesByPath,
  exampleTitle,
  onSelectFilter,
  onClearFilters,
  onSearchAllSource,
}: GallerySidebarTreeProps) {
  const { t } = useGalleryTranslation();
  const navRef = useRef<HTMLElement>(null);
  const [collapsedDomains, setCollapsedDomains] = useState<Set<GalleryDomainKey>>(() => new Set());
  const [collapsedSubs, setCollapsedSubs] = useState<Set<GallerySubcategoryKey>>(() => new Set());

  const normalizedFilter = normalizeFilterKey(activeFilter);
  const searching = query.trim().length > 0;

  const tree = useMemo(() => {
    const byDomain = new Map<GalleryDomainKey, Map<GallerySubcategoryKey, ComponentSource[]>>();
    for (const item of items) {
      const { domain, subcategory } = classifyComponent(item);
      let subMap = byDomain.get(domain);
      if (!subMap) {
        subMap = new Map();
        byDomain.set(domain, subMap);
      }
      const list = subMap.get(subcategory) ?? [];
      list.push(item);
      subMap.set(subcategory, list);
    }

    return DOMAIN_ORDER.flatMap((domain) => {
      const subMap = byDomain.get(domain);
      if (!subMap) return [];
      const subcategories = DOMAIN_SUBCATEGORIES[domain].flatMap((sub) => {
        const list = subMap.get(sub);
        if (!list || list.length === 0) return [];
        const sorted = [...list].sort((a, b) =>
          formatModuleLeafName(a).localeCompare(formatModuleLeafName(b), undefined, { sensitivity: "base" }),
        );
        return [{ key: sub, items: sorted }];
      });
      if (subcategories.length === 0) return [];
      const count = subcategories.reduce((sum, entry) => sum + entry.items.length, 0);
      return [{ key: domain, count, subcategories }];
    });
  }, [items]);

  // Ensure the active component's branch is open and scrolled into view.
  useEffect(() => {
    if (!selectedPath) return;
    const activeItem = items.find((item) => item.path === selectedPath);
    if (!activeItem) return;
    const { domain, subcategory } = classifyComponent(activeItem);
    setCollapsedDomains((prev) => {
      if (!prev.has(domain)) return prev;
      const next = new Set(prev);
      next.delete(domain);
      return next;
    });
    setCollapsedSubs((prev) => {
      if (!prev.has(subcategory)) return prev;
      const next = new Set(prev);
      next.delete(subcategory);
      return next;
    });
    requestAnimationFrame(() => {
      const link = navRef.current?.querySelector<HTMLElement>('a[aria-current="page"]');
      link?.scrollIntoView({ block: "nearest" });
    });
  }, [items, selectedPath]);

  const allCollapsed = tree.length > 0 && tree.every((d) => collapsedDomains.has(d.key));

  const toggleAll = () => {
    if (allCollapsed) {
      setCollapsedDomains(new Set());
      setCollapsedSubs(new Set());
    } else {
      setCollapsedDomains(new Set(tree.map((d) => d.key)));
    }
  };

  const toggleDomain = (domain: GalleryDomainKey) => {
    setCollapsedDomains((prev) => {
      const next = new Set(prev);
      if (next.has(domain)) next.delete(domain);
      else next.add(domain);
      return next;
    });
  };

  const toggleSub = (sub: GallerySubcategoryKey) => {
    setCollapsedSubs((prev) => {
      const next = new Set(prev);
      if (next.has(sub)) next.delete(sub);
      else next.add(sub);
      return next;
    });
  };

  const selectDomainFilter = (domain: GalleryDomainKey) => {
    const target = domainFilterKey(domain);
    setCollapsedDomains((prev) => {
      if (!prev.has(domain)) return prev;
      const next = new Set(prev);
      next.delete(domain);
      return next;
    });
    onSelectFilter(normalizedFilter === target && selectedPath === null ? "All" : target);
  };

  const selectSubFilter = (domain: GalleryDomainKey, sub: GallerySubcategoryKey) => {
    const target = subcategoryFilterKey(sub);
    setCollapsedDomains((prev) => {
      if (!prev.has(domain)) return prev;
      const next = new Set(prev);
      next.delete(domain);
      return next;
    });
    setCollapsedSubs((prev) => {
      if (!prev.has(sub)) return prev;
      const next = new Set(prev);
      next.delete(sub);
      return next;
    });
    onSelectFilter(normalizedFilter === target && selectedPath === null ? "All" : target);
  };

  return (
    <>
      <div className="gallery-tree-toolbar">
        <span className="gallery-tree-toolbar-label">
          <span>{t("ui.sources")}</span>
          <span className="gallery-tree-count">{items.length}</span>
        </span>
        {tree.length > 0 && !searching ? (
          <button
            type="button"
            className="gallery-tree-action focus-visible:ring-2 focus-visible:ring-ring"
            onClick={toggleAll}
          >
            {t(allCollapsed ? "ui.expandAll" : "ui.collapseAll")}
          </button>
        ) : null}
      </div>

      <nav ref={navRef} className="gallery-source-list" aria-label={t("ui.sources")}>
        {tree.map((domainNode) => {
          const DomainIcon = DOMAIN_ICONS[domainNode.key];
          const domainOpen = searching || !collapsedDomains.has(domainNode.key);
          const domainKey = domainFilterKey(domainNode.key);
          const domainActive = normalizedFilter === domainKey;
          const domainLabel = t(`ui.taxonomy.domains.${domainNode.key}`);

          return (
            <div key={domainNode.key} className="gallery-tree-domain">
              <div className="gallery-tree-domain-row" data-active={domainActive ? "true" : "false"}>
                <button
                  type="button"
                  className="gallery-tree-chevron focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={`${t(domainOpen ? "ui.collapseAll" : "ui.expandAll")}: ${domainLabel}`}
                  aria-expanded={domainOpen}
                  onClick={() => toggleDomain(domainNode.key)}
                >
                  <ChevronRight
                    className={`h-3 w-3 transition-transform ${domainOpen ? "rotate-90" : "rtl:rotate-180"}`}
                    aria-hidden="true"
                  />
                </button>
                <button
                  type="button"
                  className="gallery-tree-domain-btn focus-visible:ring-2 focus-visible:ring-ring"
                  aria-pressed={domainActive}
                  onClick={() => selectDomainFilter(domainNode.key)}
                >
                  <DomainIcon className="h-3.5 w-3.5 shrink-0 opacity-75" aria-hidden="true" />
                  <span className="truncate">{domainLabel}</span>
                  <span className="gallery-tree-count" aria-hidden="true">{domainNode.count}</span>
                </button>
              </div>

              {domainOpen ? (
                <div className="gallery-tree-children">
                  {domainNode.subcategories.map((subNode) => {
                    const subOpen = searching || !collapsedSubs.has(subNode.key);
                    const subKey = subcategoryFilterKey(subNode.key);
                    const subActive = normalizedFilter === subKey;
                    const subLabel = t(`ui.taxonomy.subs.${subNode.key}`);

                    return (
                      <div key={subNode.key} className="gallery-tree-sub">
                        <div className="gallery-tree-sub-row" data-active={subActive ? "true" : "false"}>
                          <button
                            type="button"
                            className="gallery-tree-chevron focus-visible:ring-2 focus-visible:ring-ring"
                            aria-label={`${t(subOpen ? "ui.collapseAll" : "ui.expandAll")}: ${subLabel}`}
                            aria-expanded={subOpen}
                            onClick={() => toggleSub(subNode.key)}
                          >
                            <ChevronRight
                              className={`h-2.5 w-2.5 transition-transform ${subOpen ? "rotate-90" : "rtl:rotate-180"}`}
                              aria-hidden="true"
                            />
                          </button>
                          <button
                            type="button"
                            className="gallery-tree-sub-btn focus-visible:ring-2 focus-visible:ring-ring"
                            aria-pressed={subActive}
                            onClick={() => selectSubFilter(domainNode.key, subNode.key)}
                          >
                            <span className="truncate">{subLabel}</span>
                            <span className="gallery-tree-count" aria-hidden="true">{subNode.items.length}</span>
                          </button>
                        </div>

                        {subOpen ? (
                          <div className="gallery-tree-leaves">
                            {subNode.items.map((item) => {
                              const example = examplesByPath.get(item.path);
                              const leafName = formatModuleLeafName(item);
                              const humanTitle = example ? cleanHumanTitle(exampleTitle(example)) : null;
                              const showSubtitle = Boolean(
                                humanTitle && humanTitle.toLowerCase() !== leafName.toLowerCase(),
                              );

                              return (
                                <a
                                  key={item.path}
                                  href={`#${new URLSearchParams({ component: item.path })}`}
                                  aria-current={selectedPath === item.path ? "page" : undefined}
                                  className="gallery-source-link focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                  <span className="gallery-leaf-main">
                                    <span className="gallery-leaf-top">
                                      <span className="truncate">{leafName}</span>
                                      {view === "all" ? (
                                        <span className="gallery-leaf-badge">
                                          {example ? t("ui.previewBadge") : t("ui.sourceOnlyBadge")}
                                        </span>
                                      ) : null}
                                    </span>
                                    {showSubtitle ? (
                                      <span className="gallery-leaf-sub" aria-hidden="true">{humanTitle}</span>
                                    ) : null}
                                  </span>
                                </a>
                              );
                            })}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}

        {!loading && items.length === 0 ? (
          <div className="space-y-2.5 px-3 py-4 text-xs text-muted-foreground">
            <p>{t(view === "previews" ? "ui.noPreviews" : "ui.noSources")}</p>
            {query || normalizedFilter !== "All" ? (
              <Button variant="outline" size="sm" onClick={onClearFilters}>
                {t("ui.clearFilters")}
              </Button>
            ) : null}
            {view === "previews" ? (
              <Button variant="ghost" size="sm" onClick={onSearchAllSource}>
                {t("ui.searchAllSource")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </nav>
    </>
  );
}
