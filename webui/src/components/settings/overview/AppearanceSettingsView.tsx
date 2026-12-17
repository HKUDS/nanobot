import { useId, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { LayoutGroup, motion } from "motion/react";
import { Check, Monitor, Moon, Sun } from "@/icons";
import { useTranslation } from "react-i18next";

import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { SettingsGroup, SettingsRow, SettingsSectionTitle } from "@/components/settings/shared/SettingsControls";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { BlurMorph, SegmentedHighlight, useMotionAllowed } from "@/components/ui/motion-primitives";
import { ToggleButton } from "@/components/ui/toggle-button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { BackgroundSettings } from "./BackgroundSettings";
import { useBackground } from "@/providers/BackgroundProvider";
import { SegmentedControl } from "@/components/ui/segmented-control";
import type { ThemePreference } from "@/hooks/useTheme";
import type { FileEditDisplayMode, LocalActivityMode, LocalPreferences } from "@/lib/local-preferences";
import { ReadingSettings } from "./ReadingSettings";
import "./appearance-settings.css";

function AnimatedSettingsHint({
  children,
  description,
  contentKey,
}: {
  children: ReactNode;
  description: string;
  contentKey: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <TooltipProvider>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={(event) => { event.preventDefault(); setOpen(true); }}
            className="touch-target-48 inline-flex max-w-full cursor-help items-center justify-center rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {children}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-[min(22rem,calc(100vw-2rem))] select-none whitespace-normal text-pretty leading-5">
          <BlurMorph contentKey={contentKey} inline>
            {description}
          </BlurMorph>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function AppearanceSettingsView({ themePreference, onChangeTheme, localPrefs, onChangeLocalPrefs }: {
  themePreference: ThemePreference;
  onChangeTheme: (preference: ThemePreference) => void;
  localPrefs: LocalPreferences;
  onChangeLocalPrefs: Dispatch<SetStateAction<LocalPreferences>>;
}) {
  const { t } = useTranslation();
  const themeId = useId();
  const styleId = useId();
  const background = useBackground();
  const { themeStyle } = localPrefs;
  const custom = themeStyle === "custom" && background?.artwork ? "texture"
    : themeStyle === "default" && background?.hasBackground ? "wallpaper" : null;
  const selected = themeStyle === "paper" || themeStyle === "sunset" ? themeStyle : custom ?? "plain";
  const styles = [
    { value: "plain", label: t("settings.values.default") },
    { value: "paper", label: t("settings.appearance.paper") },
    { value: "sunset", label: t("settings.appearance.sunset") },
  ] as const;
  const setStyle = (themeStyle: LocalPreferences["themeStyle"]) =>
    onChangeLocalPrefs(previous => ({ ...previous, themeStyle }));
  const motionAllowed = useMotionAllowed();
  const themes = [
    { value: "system", label: t("settings.appearance.system"), icon: Monitor },
    { value: "light", label: t("settings.values.light"), icon: Sun },
    { value: "dark", label: t("settings.values.dark"), icon: Moon },
  ] as const;
  const editHelp = { summary: "summaryHelp", diff: "diffHelp", collapsed_diff: "collapsedHelp" } as const;

  return <div className="settings-stack appearance-page">
    <section data-settings-target="appearance:theme" data-settings-highlight-host="">
      <SettingsSectionTitle>{t("settings.rows.theme")}</SettingsSectionTitle>
      <fieldset>
        <legend className="sr-only">{t("settings.rows.theme")}</legend>
        <LayoutGroup id={themeId}>
          <div className="appearance-theme-grid">
            {themes.map(({ value, label, icon: Icon }) => {
              const active = themePreference === value;
              return <label key={value} className="group appearance-theme-option">
                <input className="appearance-theme-input" type="radio" name={themeId} value={value}
                  checked={active} onChange={() => onChangeTheme(value)} />
                <span className="appearance-theme-card glass-control relative">
                  {active ? (
                    <SegmentedHighlight
                      layoutId={`appearance-theme-highlight-${themeId}`}
                      className="pointer-events-none absolute -inset-px rounded-[var(--radius-panel)] bg-foreground/[0.055] dark:bg-white/[0.1]"
                    />
                  ) : null}
                  <span className="appearance-theme-miniature transition-transform duration-200 ease-out motion-safe:group-hover:-translate-y-0.5" data-mode={value} aria-hidden>
                    <span className="appearance-mini-topbar">
                      <span className="appearance-mini-brand" />
                      <span className="appearance-mini-pill" />
                    </span>
                    <span className="appearance-mini-main"><span /><span /><span /><span /></span>
                    <span className="appearance-mini-sky"><Sun /><Moon /></span>
                  </span>
                  <span className="appearance-theme-label text-ui-label">
                    <span className="flex min-w-0 items-center gap-1.5"><Icon className="h-3.5 w-3.5 shrink-0" aria-hidden /><span>{label}</span></span>
                    <motion.span
                      className="inline-flex shrink-0"
                      initial={false}
                      animate={motionAllowed ? { scale: active ? 1 : 0.55 } : undefined}
                      transition={MOTION_SPRINGS.bouncy}
                    >
                      <Check className="appearance-theme-check h-3.5 w-3.5 shrink-0" aria-hidden />
                    </motion.span>
                  </span>
                </span>
              </label>;
            })}
          </div>
        </LayoutGroup>
      </fieldset>
    </section>

    <section data-settings-target="appearance:style" data-settings-highlight-host="">
      <SettingsSectionTitle>{t("settings.appearance.style")}</SettingsSectionTitle>
      <fieldset className="appearance-style-grid">
        <legend className="sr-only">{t("settings.appearance.style")}</legend>
        {styles.map(({ value, label }) => (
          <label key={value} className="appearance-theme-option">
            <input className="appearance-theme-input" type="radio" name={styleId} value={value}
              checked={selected === value} onChange={() => setStyle(value)} />
            <span className="appearance-theme-card glass-control">
              <span className="appearance-style-sample" data-style={value} aria-hidden />
              <span className="appearance-theme-label text-ui-label">
                <span>{label}</span>
                <Check className="appearance-theme-check h-3.5 w-3.5 shrink-0" aria-hidden />
              </span>
            </span>
          </label>
        ))}
        <BackgroundSettings active={custom} onApply={setStyle} />
      </fieldset>
    </section>

    <section>
      <SettingsSectionTitle>{t("settings.appearance.reading")}</SettingsSectionTitle>
      <ReadingSettings preferences={localPrefs} onChange={onChangeLocalPrefs} />
    </section>

    <section>
      <SettingsSectionTitle>{t("settings.sections.interface")}</SettingsSectionTitle>
      <SettingsGroup>
        <SettingsRow targetId="appearance:language" title={t("settings.rows.language")}><LanguageSwitcher /></SettingsRow>
        <SettingsRow targetId="appearance:brand-logos" title={t("settings.rows.brandLogos")} description={t("settings.legal.thirdPartyBrands")}>
          <ToggleButton checked={localPrefs.brandLogos}
            onChange={(brandLogos) => onChangeLocalPrefs((previous) => ({ ...previous, brandLogos }))}
            ariaLabel={t("settings.rows.brandLogos")}
            label={t(localPrefs.brandLogos ? "settings.values.on" : "settings.values.off")} />
        </SettingsRow>
      </SettingsGroup>
    </section>

    <section>
      <SettingsSectionTitle>
        <SettingsHint description={t("settings.appearance.processHelp")}>{t("settings.appearance.process")}</SettingsHint>
      </SettingsSectionTitle>
      <SettingsGroup>
        <SettingsRow
          targetId="appearance:activity-mode"
          title={
            <AnimatedSettingsHint
              contentKey={localPrefs.activityMode}
              description={t(`settings.appearance.${localPrefs.activityMode === "auto" ? "autoHelp" : "expandedHelp"}`)}
            >
              {t("settings.rows.activityMode")}
            </AnimatedSettingsHint>
          }
        >
          <SegmentedControl<LocalActivityMode> value={localPrefs.activityMode}
            ariaLabel={t("settings.rows.activityMode")}
            options={[{ value: "auto", label: t("settings.values.collapsed") }, { value: "expanded", label: t("settings.values.expanded") }]}
            onChange={(activityMode) => onChangeLocalPrefs((previous) => ({ ...previous, activityMode }))} />
        </SettingsRow>
        <div className="settings-group-divider">
          <SettingsRow
            targetId="appearance:file-edit-display"
            title={
              <AnimatedSettingsHint
                contentKey={localPrefs.fileEditDisplayMode}
                description={t(`settings.appearance.${editHelp[localPrefs.fileEditDisplayMode]}`)}
              >
                {t("settings.rows.fileEditDisplay")}
              </AnimatedSettingsHint>
            }
          >
            <SegmentedControl<FileEditDisplayMode> value={localPrefs.fileEditDisplayMode}
              ariaLabel={t("settings.rows.fileEditDisplay")}
              options={[
                { value: "summary", label: t("settings.values.summary") },
                { value: "diff", label: t("settings.values.diff") },
                { value: "collapsed_diff", label: t("settings.values.collapsedDiff") },
              ]}
              onChange={(fileEditDisplayMode) => onChangeLocalPrefs((previous) => ({ ...previous, fileEditDisplayMode }))} />
          </SettingsRow>
        </div>
      </SettingsGroup>
    </section>
  </div>;
}
