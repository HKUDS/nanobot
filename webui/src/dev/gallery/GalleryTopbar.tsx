import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { Moon, PanelLeft, Sun } from "@/icons";
import { useGalleryTranslation } from "./i18n";

export type GalleryStyle = "clean" | "paper" | "sunset";

function GithubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

interface GalleryTopbarProps {
  theme: "light" | "dark";
  onThemeChange: (next: "light" | "dark") => void;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  onOpenLibrary: () => void;
}

export function GalleryTopbar({
  theme,
  onThemeChange,
  sidebarCollapsed,
  onToggleSidebar,
  onOpenLibrary,
}: GalleryTopbarProps) {
  const { t } = useGalleryTranslation();

  return (
    <header className="gallery-header">
      <div className="flex min-w-0 items-center gap-2">
        {sidebarCollapsed ? (
          <button
            type="button"
            className="gallery-icon-btn focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={t("ui.toggleSidebar")}
            title={t("ui.toggleSidebar")}
            onClick={onToggleSidebar}
          >
            <PanelLeft className="h-4 w-4" aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          onClick={onOpenLibrary}
          className="flex min-w-0 items-center gap-2 rounded-md py-0.5 text-start focus-visible:ring-2 focus-visible:ring-ring"
        >
          {sidebarCollapsed ? (
            <img src="/brand/nanobot_mark.svg" alt="" className="h-4 w-4 shrink-0 select-none" draggable={false} />
          ) : null}
          <h1 className="gallery-topbar-eyebrow truncate">{t("ui.title")}</h1>
        </button>
      </div>

      <div className="gallery-topbar-controls">
        <div className="gallery-theme-pill" role="group" aria-label={t("ui.darkMode")}>
          <button
            type="button"
            className="gallery-theme-btn focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={t("ui.lightMode")}
            aria-pressed={theme === "light"}
            onClick={() => onThemeChange("light")}
          >
            <Sun className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="gallery-theme-btn focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={t("ui.darkMode")}
            aria-pressed={theme === "dark"}
            onClick={() => onThemeChange("dark")}
          >
            <Moon className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        <LanguageSwitcher className="gallery-lang-trigger" />

        <a
          href="https://github.com/HKUDS/nanobot"
          target="_blank"
          rel="noopener noreferrer"
          className="gallery-topbar-btn gallery-github-pill focus-visible:ring-2 focus-visible:ring-ring"
        >
          <GithubMark className="h-3.5 w-3.5 shrink-0" />
          <span>MIT</span>
        </a>
      </div>
    </header>
  );
}
