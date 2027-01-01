import { useEffect, useState } from "react";

import { CodeBlock } from "@/components/CodeBlock";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MorphCopyIcon } from "@/components/ui/motion-primitives";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import {
  AppearanceIcon,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Columns2,
  Eye,
  FileCode2,
  Monitor,
  Moon,
  RotateCcw,
  Sun,
} from "@/icons";
import type { ComponentExample } from "./example";
import type { ComponentSource } from "./inventory";
import type { GalleryStyle } from "./GalleryTopbar";
import { useGalleryTranslation } from "./i18n";
import { classifyComponent, domainFilterKey, subcategoryFilterKey } from "./taxonomy";

const styleLabelKeys: Record<GalleryStyle, string> = {
  clean: "ui.styleClean",
  paper: "ui.stylePaper",
  sunset: "ui.styleSunset",
};

interface GalleryDetailViewProps {
  current: ComponentSource;
  example: ComponentExample | undefined;
  inventoryByPath: Map<string, ComponentSource>;
  relatedExamples: ComponentExample[];
  previousItem: ComponentSource | undefined;
  nextItem: ComponentSource | undefined;
  theme: "light" | "dark";
  style: GalleryStyle;
  onThemeChange: (next: "light" | "dark") => void;
  onStyleChange: (next: GalleryStyle) => void;
  exampleTitle: (example: ComponentExample) => string;
  onOpenLibrary: (filter?: string) => void;
  onOpenComponent: (path: string) => void;
}

export function GalleryDetailView({
  current,
  example,
  inventoryByPath,
  relatedExamples,
  previousItem,
  nextItem,
  theme,
  style,
  onThemeChange,
  onStyleChange,
  exampleTitle,
  onOpenLibrary,
  onOpenComponent,
}: GalleryDetailViewProps) {
  const { t } = useGalleryTranslation();
  const [stageTab, setStageTab] = useState<"preview" | "code">("preview");
  const [viewport, setViewport] = useState<"desktop" | "mobile">("desktop");
  const [resetKey, setResetKey] = useState(0);
  const [activeFile, setActiveFile] = useState<string>(current.path);

  useEffect(() => {
    setStageTab("preview");
    setResetKey(0);
    setActiveFile(current.path);
  }, [current.path]);

  const codeFiles = example ? example.files : [current.path];
  const resolvedActiveFile = codeFiles.includes(activeFile) ? activeFile : codeFiles[0];
  const activeFileSource = inventoryByPath.get(resolvedActiveFile)?.source ?? current.source;

  const primaryCopyText = stageTab === "code" ? activeFileSource : (example?.code ?? current.source);
  const { copied: primaryCopied, copy: copyPrimary } = useCopyFeedback(primaryCopyText);
  const { copied: pathCopied, copy: copyPath } = useCopyFeedback(current.path);
  const { copied: usageCopied, copy: copyUsage } = useCopyFeedback(example?.code ?? "");

  const displayTitle = example ? exampleTitle(example) : current.name;
  const { domain, subcategory } = classifyComponent(current);

  return (
    <article className="gallery-detail-shell" key={current.path}>
      <nav className="gallery-breadcrumbs" aria-label={t("ui.navigation")}>
        <button
          type="button"
          className="gallery-breadcrumb-btn focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onOpenLibrary()}
        >
          {t("ui.library")}
        </button>
        <ChevronRight className="h-3 w-3 shrink-0 opacity-60 rtl:rotate-180" aria-hidden="true" />
        <button
          type="button"
          className="gallery-breadcrumb-btn focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onOpenLibrary(domainFilterKey(domain))}
        >
          {t(`ui.taxonomy.domains.${domain}`)}
        </button>
        <ChevronRight className="h-3 w-3 shrink-0 opacity-60 rtl:rotate-180" aria-hidden="true" />
        <button
          type="button"
          className="gallery-breadcrumb-btn focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onOpenLibrary(subcategoryFilterKey(subcategory))}
        >
          {t(`ui.taxonomy.subs.${subcategory}`)}
        </button>
        <ChevronRight className="h-3 w-3 shrink-0 opacity-60 rtl:rotate-180" aria-hidden="true" />
        <span className="truncate font-medium text-foreground">{displayTitle}</span>
      </nav>

      <header className="gallery-detail-header">
        <h2 className="gallery-detail-title">{displayTitle}</h2>
        {example ? <p className="gallery-detail-lead">{t(example.description)}</p> : null}
        <div className="gallery-path-bar">
          <span className="text-[var(--g-text-subtle)] select-none" aria-hidden="true">$</span>
          <code className="min-w-0 truncate select-all">{current.path}</code>
          <button
            type="button"
            className="gallery-icon-btn h-6 w-6 rounded-full focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={pathCopied ? t("ui.copied") : t("ui.copyPath")}
            title={pathCopied ? t("ui.copied") : t("ui.copyPath")}
            onClick={() => void copyPath()}
          >
            <MorphCopyIcon copied={pathCopied} className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {example ? (
        <>
          <div className="gallery-stage-toolbar">
            <div className="gallery-stage-tabs" role="tablist" aria-label={t("ui.componentPreview")}>
              <button
                type="button"
                role="tab"
                aria-selected={stageTab === "preview"}
                className="gallery-stage-tab focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setStageTab("preview")}
              >
                <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("ui.previews")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={stageTab === "code"}
                className="gallery-stage-tab focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setStageTab("code")}
              >
                <FileCode2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("ui.code")}</span>
              </button>
            </div>

            <div className="gallery-stage-actions">
              {stageTab === "preview" ? (
                <>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        className="gallery-picker-trigger focus-visible:ring-2 focus-visible:ring-ring"
                        aria-label={`${t("ui.style")}: ${t(styleLabelKeys[style])}`}
                      >
                        <AppearanceIcon className="h-3.5 w-3.5" aria-hidden="true" />
                        <span className="gallery-picker-name hidden sm:inline">{t("ui.style")}</span>
                        <span className="gallery-picker-value">{t(styleLabelKeys[style])}</span>
                        <ChevronDown className="h-3 w-3 opacity-60" aria-hidden="true" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-[160px]">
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

                  <span className="gallery-toolbar-sep hidden sm:inline-block" aria-hidden="true" />

                  <div className="hidden items-center gap-0.5 sm:flex">
                    <button
                      type="button"
                      className="gallery-stage-icon-btn focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={t("ui.lightMode")}
                      aria-pressed={theme === "light"}
                      onClick={() => onThemeChange("light")}
                    >
                      <Sun className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="gallery-stage-icon-btn focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={t("ui.darkMode")}
                      aria-pressed={theme === "dark"}
                      onClick={() => onThemeChange("dark")}
                    >
                      <Moon className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>

                  <span className="gallery-toolbar-sep hidden sm:inline-block" aria-hidden="true" />

                  <div className="hidden items-center gap-0.5 sm:flex">
                    <button
                      type="button"
                      className="gallery-stage-icon-btn focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={t("ui.desktopWidth")}
                      title={t("ui.desktopWidth")}
                      aria-pressed={viewport === "desktop"}
                      onClick={() => setViewport("desktop")}
                    >
                      <Monitor className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="gallery-stage-icon-btn focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={t("ui.mobileWidth")}
                      title={t("ui.mobileWidth")}
                      aria-pressed={viewport === "mobile"}
                      onClick={() => setViewport("mobile")}
                    >
                      <Columns2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>

                  <button
                    type="button"
                    className="gallery-stage-icon-btn focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={t("ui.resetPreview")}
                    title={t("ui.resetPreview")}
                    onClick={() => setResetKey((value) => value + 1)}
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </>
              ) : null}

              <button
                type="button"
                className="gallery-copy-primary focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => void copyPrimary()}
              >
                <MorphCopyIcon copied={primaryCopied} className="h-3.5 w-3.5" />
                <span>{primaryCopied ? t("ui.copied") : t("ui.copyCode")}</span>
              </button>
            </div>
          </div>

          {stageTab === "preview" ? (
            <section
              aria-label={t("ui.componentPreview")}
              className="gallery-preview"
              data-viewport={viewport}
            >
              <div className="gallery-preview-frame">
                <example.Preview key={`${current.path}-${resetKey}`} />
              </div>
            </section>
          ) : (
            <section aria-label={t("ui.sourceCode")} className="gallery-code-window">
              <div className="gallery-code-window-head">
                <div className="gallery-code-file-tabs" role="tablist" aria-label={t("ui.sourceCode")}>
                  {codeFiles.map((file) => (
                    <button
                      key={file}
                      type="button"
                      role="tab"
                      aria-selected={resolvedActiveFile === file}
                      className="gallery-code-file-tab focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => setActiveFile(file)}
                    >
                      <FileCode2 className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
                      <span>{file.split("/").pop()}</span>
                    </button>
                  ))}
                </div>
                <span className="font-mono text-[11px] opacity-65">TSX</span>
              </div>
              <div className="gallery-code-body-wrap max-h-[34rem]">
                <CodeBlock
                  language="tsx"
                  code={activeFileSource}
                  chrome="none"
                  showLineNumbers
                  wrapLongLines={false}
                  showCopyButton={false}
                />
              </div>
            </section>
          )}

          <section className="gallery-doc-section">
            <h3 className="gallery-doc-h2">{t("ui.usage")}</h3>
            <p className="gallery-doc-p">{t(example.options)}</p>
            <div className="gallery-code-shell">
              <div className="gallery-code-shell-head">
                <span className="inline-flex items-center gap-1.5 font-mono text-xs">
                  <FileCode2 className="h-3.5 w-3.5 opacity-70" aria-hidden="true" />
                  <span>{current.path.split("/").pop()}</span>
                </span>
                <button
                  type="button"
                  className="inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium text-[var(--g-text-muted)] transition-colors hover:bg-[var(--g-hover-bg)] hover:text-[var(--g-text)] focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => void copyUsage()}
                >
                  <MorphCopyIcon copied={usageCopied} className="h-3.5 w-3.5" />
                  <span>{usageCopied ? t("ui.copied") : t("ui.copyCode")}</span>
                </button>
              </div>
              <pre className="gallery-code">
                <code>{example.code}</code>
              </pre>
            </div>
            {example.files.length > 1 ? (
              <div className="mt-4 space-y-2">
                <p className="text-xs leading-5 text-[var(--g-text-muted)]">
                  {t("ui.composedModules", {
                    modules: example.files.map((file) => file.split("/").pop()).join(", "),
                  })}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {example.files.map((file) => (
                    <button
                      key={file}
                      type="button"
                      onClick={() => onOpenComponent(file)}
                      className="gallery-token-chip cursor-pointer transition-opacity hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {file.split("/").pop()}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </section>
        </>
      ) : (
        <section className="gallery-doc-section">
          <h3 className="gallery-doc-h2">{t("ui.sourceOnlyTitle")}</h3>
          <p className="gallery-doc-p">{t("ui.sourceOnlyDescription")}</p>
          {relatedExamples.length > 0 ? (
            <div className="space-y-2 pt-1">
              <p className="text-xs text-[var(--g-text-muted)]">{t("ui.relatedPreviews")}</p>
              <ul className="space-y-2">
                {relatedExamples.map((item) => (
                  <li key={item.files[0]}>
                    <a
                      className="inline-flex items-center gap-1.5 text-sm font-medium underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring"
                      href={`#${new URLSearchParams({ component: item.files[0] })}`}
                    >
                      {exampleTitle(item)}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      )}

      <div className="gallery-meta-grid">
        <section className="space-y-3">
          <h3 className="gallery-doc-h2">{t("ui.exports")}</h3>
          {current.exports.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {current.exports.map((symbol) => (
                <span key={symbol} className="gallery-token-chip">
                  {symbol}
                </span>
              ))}
            </div>
          ) : (
            <p className="font-mono text-xs text-[var(--g-text-muted)]">{t("ui.internalModule")}</p>
          )}
        </section>

        <section className="space-y-3">
          <h3 className="gallery-doc-h2">{t("ui.references")}</h3>
          <p className="text-xs leading-5 text-[var(--g-text-muted)]">{t("ui.referencesDescription")}</p>
          {current.usedBy.length > 0 ? (
            <ul className="space-y-1">
              {current.usedBy.map((file) =>
                inventoryByPath.has(file) ? (
                  <li key={file}>
                    <button
                      type="button"
                      className="gallery-ref-btn focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => onOpenComponent(file)}
                    >
                      <span className="min-w-0 break-all">{file}</span>
                      <ArrowRight className="h-3 w-3 shrink-0 opacity-60 rtl:rotate-180" aria-hidden="true" />
                    </button>
                  </li>
                ) : (
                  <li key={file} className="break-all font-mono text-xs text-[var(--g-text-muted)]">
                    {file}
                  </li>
                ),
              )}
            </ul>
          ) : (
            <p className="text-sm text-[var(--g-text-muted)]">{t("ui.noReferences")}</p>
          )}
        </section>
      </div>

      <details className="gallery-doc-section" open={!example}>
        <summary className="cursor-pointer text-sm font-semibold text-[var(--g-text)] focus-visible:ring-2 focus-visible:ring-ring">
          {t("ui.sourceCode")}
        </summary>
        <div className="gallery-code-shell mt-4">
          <div className="gallery-code-body-wrap max-h-[32rem]">
            <CodeBlock
              language="tsx"
              code={current.source}
              chrome="none"
              showLineNumbers
              wrapLongLines={false}
            />
          </div>
        </div>
      </details>

      {previousItem || nextItem ? (
        <nav className="gallery-pager" aria-label={t("ui.navigation")}>
          {previousItem ? (
            <button
              type="button"
              className="gallery-pager-btn focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onOpenComponent(previousItem.path)}
            >
              <span className="inline-flex items-center gap-1 text-xs text-[var(--g-text-muted)]">
                <ArrowLeft className="h-3 w-3 rtl:rotate-180" aria-hidden="true" />
                {t("ui.previousComponent")}
              </span>
              <span className="max-w-full truncate text-sm font-medium text-[var(--g-text)]">
                {previousItem.name}
              </span>
            </button>
          ) : (
            <span />
          )}
          {nextItem ? (
            <button
              type="button"
              data-align="end"
              className="gallery-pager-btn focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onOpenComponent(nextItem.path)}
            >
              <span className="inline-flex items-center gap-1 text-xs text-[var(--g-text-muted)]">
                {t("ui.nextComponent")}
                <ArrowRight className="h-3 w-3 rtl:rotate-180" aria-hidden="true" />
              </span>
              <span className="max-w-full truncate text-sm font-medium text-[var(--g-text)]">
                {nextItem.name}
              </span>
            </button>
          ) : (
            <span />
          )}
        </nav>
      ) : null}
    </article>
  );
}
