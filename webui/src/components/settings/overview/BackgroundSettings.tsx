import { useId, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import { Check, EditIcon, ImagePlus, ImagePlusLargeIcon, Plus } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { LocalToastViewport, PersistentToast, useToast } from "@/components/ui/toast";
import type { ThemeArtwork } from "@/hooks/useThemeArtwork";
import { CustomStyle } from "./CustomStyle";
import { AnimatedPresencePanel, BlurMorph, RollingNumber } from "@/components/ui/motion-primitives";
import { useUnsavedDialogGuard } from "@/components/settings/shared/useUnsavedDialogGuard";
import { useBackground } from "@/providers/BackgroundProvider";
import { useObjectUrl } from "@/hooks/useObjectUrl";
import {
  clampBackgroundVeil,
  DEFAULT_BACKGROUND_BLUR,
  DEFAULT_BACKGROUND_VEIL,
  LOW_FADE_WARNING_THRESHOLD,
  MAX_BACKGROUND_VEIL,
  MIN_BACKGROUND_VEIL,
} from "@/lib/background-guardrails";

type Mode = "texture" | "wallpaper";
const EMPTY_ART: ThemeArtwork = { light: null, dark: null, veil: DEFAULT_BACKGROUND_VEIL };

export function BackgroundSettings({ active, onApply }: {
  active?: Mode | null; onApply?: (style: "default" | "custom" | "plain") => void;
}) {
  const { t } = useTranslation();
  const showToast = useToast();
  const [mode, setMode] = useState<Mode>("texture");
  const [draft, setDraft] = useState<ThemeArtwork>(EMPTY_ART);
  const [artBusy, setArtBusy] = useState(false);
  const background = useBackground();
  const input = useRef<HTMLInputElement>(null);
  const blurId = useId();
  const veilId = useId();
  const fadeWarningId = useId();
  const [open, setOpen] = useState(false);
  const [wallpaper, setWallpaper] = useState<File | "removed" | "saved" | null>(null);
  const [fileError, setFileError] = useState(false);
  const [selectedBlur, setSelectedBlur] = useState(DEFAULT_BACKGROUND_BLUR);
  const [selectedVeil, setSelectedVeil] = useState(DEFAULT_BACKGROUND_VEIL);
  const file = typeof wallpaper === "string" ? null : wallpaper;
  const removed = wallpaper === "removed";
  const preview = useObjectUrl(removed ? null : file ?? background?.image ?? null);

  const hasPreview = !!file || (Boolean(background?.hasBackground) && !removed);
  const savedVeil = clampBackgroundVeil(background?.veil ?? DEFAULT_BACKGROUND_VEIL);
  const styleDirty = Boolean(background) && (selectedBlur !== background!.blur || selectedVeil !== savedVeil);
  const busy = Boolean(background?.busy) || artBusy;
  const sample = active ?? (background?.artwork ? "texture" : background?.hasBackground ? "wallpaper" : null);
  const artwork: ThemeArtwork = background?.artwork
    ? {
        light: background.artwork.light,
        dark: background.artwork.dark,
        veil: clampBackgroundVeil(background.artwork.veil ?? DEFAULT_BACKGROUND_VEIL),
      }
    : EMPTY_ART;
  const draftVeil = clampBackgroundVeil(draft.veil ?? DEFAULT_BACKGROUND_VEIL);
  const artVeil = clampBackgroundVeil(artwork.veil ?? DEFAULT_BACKGROUND_VEIL);
  const artChanged = draft.light !== artwork.light
    || draft.dark !== artwork.dark
    || (Boolean(draft.light || draft.dark) && draftVeil !== artVeil);
  const dirty = open && (artChanged || !!file || removed || (hasPreview && styleDirty));
  const changeImage = (next: File | "removed" | null) => {
    setWallpaper(next);
    setFileError(false);
    background?.clearError();
  };
  const setDialogOpen = (next: boolean) => {
    if (!background || busy) return;
    setOpen(next);
    if (next) setMode(sample ?? "texture");
    setDraft(next ? artwork : EMPTY_ART);
    setSelectedBlur(background.blur);
    setSelectedVeil(clampBackgroundVeil(background.veil));
    changeImage(null);
  };
  const dismissGuard = useUnsavedDialogGuard({ dirty, busy, onDiscard: () => setDialogOpen(false) });

  if (!background) return null;
  const imageLabel = t(hasPreview ? "settings.appearance.backgroundReplace" : "settings.appearance.backgroundChoose");
  const lowFadeWarning = hasPreview && selectedVeil < LOW_FADE_WARNING_THRESHOLD;
  const SampleIcon = active ? Check : EditIcon;
  const texture = mode === "texture";
  const canSave = texture
    ? artChanged || (active !== mode && !!background.artwork)
    : background.ready && (hasPreview ? !!preview && (!!file || styleDirty || active !== mode) : removed && background.hasBackground);
  const save = async () => {
    if (texture) {
      setArtBusy(true);
      try {
        if (artChanged) await background.saveArtwork({ light: draft.light, dark: draft.dark, veil: draftVeil });
        if (draft.light || draft.dark) onApply?.("custom");
        else if (active === mode) onApply?.("plain");
        setDialogOpen(false);
      } catch {
        showToast?.({ tone: "error", message: t("settings.appearance.backgroundError") });
      } finally { setArtBusy(false); }
      return;
    }
    if (file || removed) {
      const saved = file ? await background.upload(file) : await background.remove();
      if (!saved) return;
      setWallpaper("saved");
    }
    if (hasPreview && styleDirty && !(await background.setStyle(selectedBlur, clampBackgroundVeil(selectedVeil)))) return;
    if (hasPreview) onApply?.("default");
    setDialogOpen(false);
  };

  const errorToast = (props: Pick<ComponentProps<typeof PersistentToast>, "message" | "action" | "secondaryAction">) => (
    <LocalToastViewport surface="catalog">
      <PersistentToast tone="error" {...props} />
    </LocalToastViewport>
  );
  const sliders = [
    {
      id: blurId,
      label: "settings.appearance.backgroundBlur",
      value: selectedBlur,
      set: setSelectedBlur,
      min: 0,
      max: 20,
      unit: " px",
    },
    {
      id: veilId,
      label: "settings.appearance.backgroundFade",
      value: selectedVeil,
      set: (next: number) => setSelectedVeil(clampBackgroundVeil(next)),
      min: MIN_BACKGROUND_VEIL,
      max: MAX_BACKGROUND_VEIL,
      unit: "%",
      warn: lowFadeWarning,
    },
  ];
  return <>
  <Dialog open={open} onOpenChange={(next) => { if (next) setDialogOpen(true); else dismissGuard.requestDismiss(); }}>
    <DialogTrigger className="appearance-theme-card glass-control min-w-0 text-start" aria-pressed={!!active}>
      <span className="appearance-style-sample text-muted-foreground" data-style={sample ?? undefined} aria-hidden>
        {!sample && <Plus className="h-5 w-5" />}
      </span>
      <span className="appearance-theme-label text-ui-label">
        <span>{t("settings.appearance.custom")}</span>
        {sample && <SampleIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />}
      </span>
    </DialogTrigger>
    {background.loadError ? errorToast({
      message: t("settings.status.loadError"),
      action: { label: t("common.retry"), run: background.retry },
    }) : null}
    <DialogContent className="background-settings-dialog" showCloseButton={false}
      onEscapeKeyDown={event => { dismissGuard.guardEvent(event); }}
      onPointerDownOutside={event => { dismissGuard.guardEvent(event); }}>
        <DialogTitle>{t("settings.appearance.customStyle")}</DialogTitle>
        <fieldset className="grid min-w-0 gap-4" disabled={busy}>
          <SegmentedControl<Mode> mode="radio" ariaLabel={t("settings.appearance.style")} value={mode} onChange={setMode}
            className="w-full" itemClassName="flex-1" options={[
              { value: "texture", label: t("settings.appearance.texture") },
              { value: "wallpaper", label: t("settings.appearance.wallpaper") },
            ]} />
          <DialogDescription>{t(texture ? "settings.appearance.customStyleHelp" : "settings.appearance.wallpaperHelp")}</DialogDescription>
          {texture && <CustomStyle draft={draft} onChange={setDraft} setBusy={setArtBusy} busy={busy} />}
        </fieldset>
        {!texture && <>
        <button type="button" className="background-settings-preview" data-has-image={hasPreview || undefined}
          disabled={busy || !background.ready} onClick={() => input.current?.click()}
          aria-label={imageLabel}
          style={{
            ...(preview ? { backgroundImage: `url("${preview}")` } : {}),
            "--custom-background-blur": `${selectedBlur}px`,
            "--custom-background-tint": `${selectedVeil / 100}`,
          } as CSSProperties}>
          <BlurMorph contentKey={hasPreview ? "has-image" : "empty"} variant="block" className="pointer-events-none absolute inset-0 z-[1] flex items-center justify-center">
            {hasPreview ? (
              <>
                <span aria-hidden="true" className="pointer-events-none flex max-w-[85%] flex-col gap-1 px-4 pb-8 text-start">
                  <span className="text-[13px] font-medium leading-snug text-foreground">
                    {t("settings.appearance.backgroundSampleTitle", { defaultValue: "Sample conversation text" })}
                  </span>
                  <span className="text-[11.5px] leading-4 text-muted-foreground">
                    {t("settings.appearance.backgroundSampleBody", { defaultValue: "Check that messages stay easy to read over your background." })}
                  </span>
                </span>
                <span className="background-settings-preview-action pointer-events-auto">
                  <ImagePlus className="h-3.5 w-3.5" aria-hidden />
                  {imageLabel}
                </span>
              </>
            ) : <span className="background-settings-empty">
              <ImagePlusLargeIcon className="h-6 w-6" aria-hidden />
              <span>{imageLabel}</span>
            </span>}
          </BlurMorph>
        </button>
        <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(event) => {
          const next = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (!next) return;
          if (next.size > 6 * 1024 * 1024) setFileError(true);
          else changeImage(next);
        }} />
        <AnimatedPresencePanel open={hasPreview} innerClassName="grid gap-4">
          {sliders.map(({ id, label, value, set, min, max, unit, warn }) => (
            <div key={id} className="background-blur-control">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor={id} className="text-control-label">{t(label)}</label>
                <output htmlFor={id} className="text-xs tabular-nums text-muted-foreground">
                  <RollingNumber value={`${value}${unit}`} numericValue={value} />
                </output>
              </div>
              <input id={id} type="range" min={min} max={max} step={1} value={value} disabled={background.busy}
                aria-describedby={warn ? fadeWarningId : undefined}
                style={{ "--slider-progress": `${((value - min) * 100) / (max - min)}%` } as CSSProperties}
                onChange={event => set(Number(event.currentTarget.value))} />
              {warn && (
                <p id={fadeWarningId} role="status" className="text-[12px] leading-4 text-amber-700 dark:text-amber-300">
                  {t("settings.appearance.backgroundLowFadeWarning", {
                    defaultValue: "Low background fade may make text harder to read.",
                  })}
                </p>
              )}
            </div>
          ))}
        </AnimatedPresencePanel>
        {background.error ? errorToast({
          message: t(wallpaper === "saved" ? "settings.appearance.backgroundPartialError" : "settings.appearance.backgroundError"),
          secondaryAction: { label: t("common.dismiss"), run: background.clearError },
        }) : null}
        <AnimatedPresencePanel open={fileError}>
          <p role="alert" className="text-xs text-destructive">{t("settings.appearance.backgroundTooLarge")}</p>
        </AnimatedPresencePanel>
        </>}
        <DialogFooter className="background-settings-footer">
          <AnimatedPresencePanel open={!texture && hasPreview} className="background-settings-remove">
            <Button type="button" variant="ghost" size="sm" disabled={background.busy}
              onClick={() => changeImage("removed")}>
              {t("settings.appearance.backgroundRemove")}
            </Button>
          </AnimatedPresencePanel>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setDialogOpen(false)}>{t("settings.actions.cancel")}</Button>
          <Button type="button" size="sm" disabled={!canSave || busy} onClick={() => void save()}>{t(busy ? "settings.actions.saving" : "settings.actions.save")}</Button>
        </DialogFooter>
    </DialogContent>
  </Dialog>
  {dismissGuard.confirmation}
  </>;
}
