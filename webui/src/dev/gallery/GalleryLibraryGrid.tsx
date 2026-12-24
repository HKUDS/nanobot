import { Component, useEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MorphCopyIcon } from "@/components/ui/motion-primitives";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { AppearanceIcon, ArrowRight, BookOpen, ChevronDown, Maximize2, Sparkles } from "@/icons";
import type { ComponentExample } from "./example";
import type { ComponentSource } from "./inventory";
import type { GalleryStyle } from "./GalleryTopbar";
import { useGalleryTranslation } from "./i18n";
import { cleanHumanTitle } from "./taxonomy";

const styleLabelKeys: Record<GalleryStyle, string> = {
  clean: "ui.styleClean",
  paper: "ui.stylePaper",
  sunset: "ui.styleSunset",
};

class CardPreviewBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function LazyCardStage({
  eager,
  scale,
  Preview,
  fallback,
}: {
  eager: boolean;
  scale: "compact" | "wide";
  Preview: ComponentExample["Preview"];
  fallback: ReactNode;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(eager);

  useEffect(() => {
    if (mounted) return;
    if (typeof IntersectionObserver === "undefined") return;
    const node = hostRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setMounted(true);
          observer.disconnect();
        }
      },
      { rootMargin: "320px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [mounted]);

  return (
    <div ref={hostRef} className="gallery-card-canvas" data-scale={scale}>
      {mounted ? (
        <div className="gallery-card-canvas-inner">
          <CardPreviewBoundary fallback={fallback}>
            <Preview />
          </CardPreviewBoundary>
        </div>
      ) : (
        <div className="gallery-card-placeholder" aria-hidden="true" />
      )}
    </div>
  );
}

function PreviewBentoCard({
  item,
  example,
  title,
  groupLabel,
  eager,
  onOpen,
}: {
  item: ComponentSource;
  example: ComponentExample;
  title: string;
  groupLabel: string;
  eager: boolean;
  onOpen: (path: string) => void;
}) {
  const { t } = useGalleryTranslation();
  const { copied, copy } = useCopyFeedback(example.code);
  const scale: "compact" | "wide" =
    item.group === "Foundations" || item.group === "Icons" ? "compact" : "wide";

  return (
    <article className="gallery-card">
      <div className="gallery-card-stage">
        <div className="gallery-card-stage-top">
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            className="gallery-card-expand"
            title={title}
            onClick={() => onOpen(item.path)}
          >
            <Maximize2 className="h-3 w-3" aria-hidden="true" />
          </button>
          <span className="gallery-card-badge">{groupLabel}</span>
        </div>

        <LazyCardStage
          eager={eager}
          scale={scale}
          Preview={example.Preview}
          fallback={
            <div className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
              {item.name}
            </div>
          }
        />
      </div>

      <div className="gallery-card-footer">
        <div className="min-w-0 flex-1">
          <h3>
            <button
              type="button"
              className="gallery-card-title focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onOpen(item.path)}
            >
              {title}
            </button>
          </h3>
          <p className="gallery-card-desc">{t(example.description)}</p>
        </div>
        <button
          type="button"
          className="gallery-card-copy focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={copied ? t("ui.copied") : t("ui.copyCode")}
          title={copied ? t("ui.copied") : t("ui.copyCode")}
          onClick={() => void copy()}
        >
          <MorphCopyIcon copied={copied} className="h-3.5 w-3.5" />
        </button>
      </div>
    </article>
  );
}

function SourceOnlyCard({
  item,
  groupLabel,
  onOpen,
}: {
  item: ComponentSource;
  groupLabel: string;
  onOpen: (path: string) => void;
}) {
  const { t } = useGalleryTranslation();

  return (
    <article className="gallery-source-card">
      <div className="min-w-0 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="gallery-card-badge">{groupLabel}</span>
          <span className="text-[11px] text-muted-foreground">{t("ui.sourceOnlyBadge")}</span>
        </div>
        <h3>
          <button
            type="button"
            className="gallery-card-title focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onOpen(item.path)}
          >
            {item.name}
          </button>
        </h3>
        <p className="break-all font-mono text-[11px] text-muted-foreground">{item.path}</p>
        {item.exports.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {item.exports.slice(0, 4).map((name) => (
              <span key={name} className="gallery-token-chip">
                {name}
              </span>
            ))}
            {item.exports.length > 4 ? (
              <span className="gallery-token-chip">+{item.exports.length - 4}</span>
            ) : null}
          </div>
        ) : null}
      </div>

      <button
        type="button"
        onClick={() => onOpen(item.path)}
        className="inline-flex items-center gap-1.5 self-start rounded-md text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span>{t("ui.sourceCode")}</span>
        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </article>
  );
}

const FEATURED_CARD_ORDER = [
  "webui/src/components/thread/ThreadComposer.tsx",
  "webui/src/components/thread/AgentActivityCluster.tsx",
  "webui/src/components/settings/TokenUsageCard.tsx",
  "webui/src/components/thread/activity/FileEditRow.tsx",
  "webui/src/components/ui/button.tsx",
  "webui/src/components/thread/ThreadMessages.tsx",
  "webui/src/components/thread/GoalIsland.tsx",
  "webui/src/components/thread/activity/WebSearchRun.tsx",
  "webui/src/components/ui/input.tsx",
];

// Deduplicate multi-file examples into a single visual bento card so each preview appears once.
export function buildLibraryCards(
  filtered: ComponentSource[],
  examplesByPath: Map<string, ComponentExample>,
  view: "previews" | "all",
  group: string,
  query: string,
): Array<{ item: ComponentSource; example?: ComponentExample }> {
  const cards: Array<{ item: ComponentSource; example?: ComponentExample }> = [];
  const seenExamples = new Set<ComponentExample>();
  for (const item of filtered) {
    const example = examplesByPath.get(item.path);
    if (example) {
      if (seenExamples.has(example)) continue;
      seenExamples.add(example);
      cards.push({ item, example });
    } else if (view === "all") {
      cards.push({ item });
    }
  }
  if (group === "All" && !query.trim()) {
    cards.sort((a, b) => {
      const aFiles = a.example?.files ?? [a.item.path];
      const bFiles = b.example?.files ?? [b.item.path];
      const aFeat = FEATURED_CARD_ORDER.findIndex((p) => aFiles.includes(p));
      const bFeat = FEATURED_CARD_ORDER.findIndex((p) => bFiles.includes(p));
      if (aFeat !== -1 && bFeat !== -1) return aFeat - bFeat;
      if (aFeat !== -1) return -1;
      if (bFeat !== -1) return 1;
      return 0;
    });
  }
  return cards;
}

export interface LibraryFilterOption {
  value: string;
  label: string;
  count: number;
  kind: "all" | "domain" | "sub";
}

interface GalleryLibraryGridProps {
  loading: boolean;
  error: boolean;
  view: "previews" | "all";
  query: string;
  group: string;
  style: GalleryStyle;
  filtered: ComponentSource[];
  filterOptions: LibraryFilterOption[];
  examplesByPath: Map<string, ComponentExample>;
  exampleTitle: (example: ComponentExample) => string;
  filterLabel: (filter: string) => string;
  itemCategoryBadge: (item: ComponentSource) => string;
  onGroupChange: (next: string) => void;
  onStyleChange: (next: GalleryStyle) => void;
  onClearFilters: () => void;
  onSearchAllSource: () => void;
  onOpenComponent: (path: string) => void;
}

export function GalleryLibraryGrid({
  loading,
  error,
  view,
  query,
  group,
  style,
  filtered,
  filterOptions,
  examplesByPath,
  exampleTitle,
  filterLabel,
  itemCategoryBadge,
  onGroupChange,
  onStyleChange,
  onClearFilters,
  onSearchAllSource,
  onOpenComponent,
}: GalleryLibraryGridProps) {
  const { t } = useGalleryTranslation();
  const cards = buildLibraryCards(filtered, examplesByPath, view, group, query);
  const totalCount = filterOptions[0]?.count ?? cards.length;
  const activeGroupLabel = filterLabel(group);

  return (
    <div>
      <section className="gallery-hero">
        <h2 className="gallery-hero-title">{t("ui.heroTitle")}</h2>
      </section>

      <nav className="gallery-lib-tabs" aria-label={t("ui.componentCategory")}>
        <button
          type="button"
          className="gallery-lib-accent focus-visible:ring-2 focus-visible:ring-ring"
          aria-pressed={group === "All"}
          onClick={() => onGroupChange("All")}
        >
          <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t("ui.mitLicense")}</span>
          <span className="gallery-lib-accent-count">{totalCount}</span>
        </button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="gallery-picker-trigger focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={`${t("ui.category")}: ${activeGroupLabel}`}
            >
              <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="gallery-picker-name">{t("ui.category")}</span>
              <span className="gallery-picker-value">{activeGroupLabel}</span>
              <ChevronDown className="h-3 w-3 opacity-60" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-[26rem] min-w-[250px] overflow-y-auto">
            <DropdownMenuRadioGroup value={group} onValueChange={onGroupChange}>
              {filterOptions.map((option, index) => (
                <div key={option.value}>
                  {option.kind === "domain" && index > 0 ? <DropdownMenuSeparator /> : null}
                  <DropdownMenuRadioItem
                    value={option.value}
                    className={option.kind === "sub" ? "ps-9 text-xs text-muted-foreground" : "font-medium"}
                  >
                    <span className="flex w-full items-center justify-between gap-4">
                      <span className="truncate">{option.label}</span>
                      <span className="text-xs font-normal tabular-nums text-muted-foreground">{option.count}</span>
                    </span>
                  </DropdownMenuRadioItem>
                </div>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="gallery-picker-trigger focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={`${t("ui.style")}: ${t(styleLabelKeys[style])}`}
            >
              <AppearanceIcon className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="gallery-picker-name">{t("ui.style")}</span>
              <span className="gallery-picker-value">{t(styleLabelKeys[style])}</span>
              <ChevronDown className="h-3 w-3 opacity-60" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-[180px]">
            <DropdownMenuRadioGroup
              value={style}
              onValueChange={(next) => {
                if (next === "clean" || next === "paper" || next === "sunset") {
                  onStyleChange(next);
                }
              }}
            >
              <DropdownMenuRadioItem value="clean">{t("ui.styleClean")}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="paper">{t("ui.stylePaper")}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="sunset">{t("ui.styleSunset")}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </nav>

      {loading ? (
        <p className="py-8 text-sm text-muted-foreground">{t("ui.loadingComponents")}</p>
      ) : cards.length > 0 ? (
        <section aria-label={t("ui.componentPreview")} className="gallery-bento-grid">
          {cards.map(({ item, example }, index) =>
            example ? (
              <PreviewBentoCard
                key={item.path}
                item={item}
                example={example}
                title={cleanHumanTitle(exampleTitle(example))}
                groupLabel={itemCategoryBadge(item)}
                eager={index < 6}
                onOpen={onOpenComponent}
              />
            ) : (
              <SourceOnlyCard
                key={item.path}
                item={item}
                groupLabel={itemCategoryBadge(item)}
                onOpen={onOpenComponent}
              />
            ),
          )}
        </section>
      ) : !error ? (
        <div className="max-w-md space-y-3 py-8 text-sm text-muted-foreground">
          <p>{t(view === "previews" ? "ui.noPreviews" : "ui.noSources")}</p>
          <div className="flex flex-wrap gap-2">
            {query || group !== "All" ? (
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
        </div>
      ) : null}
    </div>
  );
}
