import { useId, useState, type Dispatch, type SetStateAction } from "react";
import { LayoutGroup, m } from "motion/react";
import { Check, Monitor, Moon, Sun } from "@/icons";
import { useTranslation } from "react-i18next";

import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { SettingsGroup, SettingsRow, SettingsSectionTitle, type ValueField } from "@/components/settings/shared/SettingsControls";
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

function ProcessRow<T extends string>({ targetId, title, value, options, onChange }: ValueField<T> & {
  targetId: string;
  title: string;
  options: { value: T; label: string; help: string }[];
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const selected = options.find(option => option.value === value) ?? options[0];
  const hint = (
    <TooltipProvider>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={(event) => { event.preventDefault(); setOpen(true); }}
            className="touch-target-48 inline-flex max-w-full cursor-help items-center justify-center rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {title}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-[min(22rem,calc(100vw-2rem))] select-none whitespace-normal text-pretty leading-5">
          <BlurMorph contentKey={value} inline>{t(`settings.appearance.${selected.help}`)}</BlurMorph>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
  return (
    <SettingsRow targetId={targetId} title={hint}>
      <SegmentedControl value={value} ariaLabel={title} onChange={onChange}
        options={options.map(({ value, label }) => ({ value, label: t(`settings.values.${label}`) }))} />
    </SettingsRow>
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
  const update = (patch: Partial<LocalPreferences>) => onChangeLocalPrefs(previous => ({ ...previous, ...patch }));
  const setStyle = (themeStyle: LocalPreferences["themeStyle"]) => update({ themeStyle });
  const motionAllowed = useMotionAllowed();
  const themes = [
    { value: "system", label: t("settings.appearance.system"), icon: Monitor },
    { value: "light", label: t("settings.values.light"), icon: Sun },
    { value: "dark", label: t("settings.values.dark"), icon: Moon },
  ] as const;

  function radio(option: typeof themes[number] | typeof styles[number]) {
    const { value, label } = option;
    const theme = "icon" in option;
    const Icon = theme ? option.icon : null;
    const active = value === (theme ? themePreference : selected);
    const check = <Check className="appearance-theme-check h-3.5 w-3.5 shrink-0" aria-hidden />;
    return <label key={value} className={theme ? "group appearance-theme-option" : "appearance-theme-option"}>
      <input className="appearance-theme-input" type="radio" name={theme ? themeId : styleId} value={value}
        checked={active} onChange={() => theme ? onChangeTheme(option.value) : setStyle(option.value)} />
      <span className={theme ? "appearance-theme-card glass-control relative" : "appearance-theme-card glass-control"}>
        {theme && active && <SegmentedHighlight
          layoutId={`appearance-theme-highlight-${themeId}`}
          className="pointer-events-none absolute -inset-px rounded-[var(--radius-panel)] bg-foreground/[0.055] dark:bg-white/[0.1]"
        />}
        {theme ? <span className="appearance-theme-miniature transition-transform duration-200 ease-out motion-safe:group-hover:-translate-y-0.5" data-mode={value} aria-hidden>
          <span className="appearance-mini-topbar">
            <span className="appearance-mini-brand" />
            <span className="appearance-mini-pill" />
          </span>
          <span className="appearance-mini-main"><span /><span /><span /><span /></span>
          <span className="appearance-mini-sky"><Sun /><Moon /></span>
        </span> : <span className="appearance-style-sample" data-style={value} aria-hidden />}
        <span className="appearance-theme-label text-ui-label">
          {Icon ? <span className="flex min-w-0 items-center gap-1.5"><Icon className="h-3.5 w-3.5 shrink-0" aria-hidden /><span>{label}</span></span> : <span>{label}</span>}
          {theme ? <m.span
            className="inline-flex shrink-0"
            initial={false}
            animate={motionAllowed ? { scale: active ? 1 : 0.55 } : undefined}
            transition={MOTION_SPRINGS.bouncy}
          >{check}</m.span> : check}
        </span>
      </span>
    </label>;
  }

  return <div className="settings-stack appearance-page">
    <section data-settings-target="appearance:theme" data-settings-highlight-host="">
      <SettingsSectionTitle>{t("settings.rows.theme")}</SettingsSectionTitle>
      <fieldset>
        <legend className="sr-only">{t("settings.rows.theme")}</legend>
        <LayoutGroup id={themeId}>
          <div className="appearance-theme-grid">{themes.map(radio)}</div>
        </LayoutGroup>
      </fieldset>
    </section>

    <section data-settings-target="appearance:style" data-settings-highlight-host="">
      <SettingsSectionTitle>{t("settings.appearance.style")}</SettingsSectionTitle>
      <fieldset className="appearance-style-grid">
        <legend className="sr-only">{t("settings.appearance.style")}</legend>
        {styles.map(radio)}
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
            onChange={brandLogos => update({ brandLogos })}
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
        <ProcessRow<LocalActivityMode> targetId="appearance:activity-mode" title={t("settings.rows.activityMode")}
          value={localPrefs.activityMode}
          options={[
            { value: "auto", label: "collapsed", help: "autoHelp" },
            { value: "expanded", label: "expanded", help: "expandedHelp" },
          ]}
          onChange={activityMode => update({ activityMode })} />
        <ProcessRow<FileEditDisplayMode> targetId="appearance:file-edit-display" title={t("settings.rows.fileEditDisplay")}
          value={localPrefs.fileEditDisplayMode}
          options={[
            { value: "summary", label: "summary", help: "summaryHelp" },
            { value: "diff", label: "diff", help: "diffHelp" },
            { value: "collapsed_diff", label: "collapsedDiff", help: "collapsedHelp" },
          ]}
          onChange={fileEditDisplayMode => update({ fileEditDisplayMode })} />
      </SettingsGroup>
    </section>
  </div>;
}
