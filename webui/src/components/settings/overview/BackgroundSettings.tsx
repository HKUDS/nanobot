import { useId, useRef, useState, type CSSProperties } from "react";
import { Check, EditIcon, ImagePlus, ImagePlusLargeIcon, Plus } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { LocalToastViewport, PersistentToast, useToast } from "@/components/ui/toast";
import type { ThemeArtwork } from "@/hooks/useThemeArtwork";
import { CustomStyle } from "./CustomStyle";
import { AnimatedPresencePanel, BlurMorph, RollingNumber } from "@/components/ui/motion-primitives";
import { useBackground } from "@/providers/BackgroundProvider";
import { useObjectUrl } from "@/hooks/useObjectUrl";

const LOW_FADE_WARNING_THRESHOLD = 50;
type Mode = "texture" | "wallpaper";
const EMPTY_ART = { light: null, dark: null };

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
  const trigger = useRef<HTMLButtonElement>(null);
  const blurId = useId();
  const veilId = useId();
  const fadeWarningId = useId();
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [removed, setRemoved] = useState(false);
  const [fileError, setFileError] = useState(false);
  const [imageSaved, setImageSaved] = useState(false);
  const [selectedBlur, setSelectedBlur] = useState(5);
  const [selectedVeil, setSelectedVeil] = useState(88);
  const image = removed ? null : file ?? background?.image ?? null;
  const preview = useObjectUrl(image);

  if (!background) return null;
  const hasPreview = !!file || (background.hasBackground && !removed);
  const lowFadeWarning = hasPreview && selectedVeil < LOW_FADE_WARNING_THRESHOLD;
  const styleDirty = selectedBlur !== background.blur || selectedVeil !== background.veil;
  const busy = background.busy || artBusy;
  const sample = active ?? (background.artwork ? "texture" : background.hasBackground ? "wallpaper" : null);
  const artChanged = draft.light !== (background.artwork?.light ?? null) || draft.dark !== (background.artwork?.dark ?? null);
  const wallpaperChanged = !!file || (removed && background.hasBackground) || (hasPreview && styleDirty);
  const canSave = mode === "texture"
    ? artChanged || (active !== mode && !!background.artwork)
    : background.ready && (!hasPreview || !!preview) && (wallpaperChanged || (active !== mode && hasPreview));
  const setDialogOpen = (next: boolean) => {
    if (busy) return;
    setOpen(next);
    if (next) setMode(sample ?? "texture");
    setDraft(next ? background.artwork ?? EMPTY_ART : EMPTY_ART);
    setFile(null);
    setRemoved(false);
    setFileError(false);
    setImageSaved(false);
    setSelectedBlur(background.blur);
    setSelectedVeil(background.veil);
    background.clearError();
  };
  const save = async () => {
    if (mode === "texture") {
      setArtBusy(true);
      try {
        if (artChanged) await background.saveArtwork(draft);
        if (draft.light || draft.dark) onApply?.("custom");
        else if (active === mode) onApply?.("plain");
        setDialogOpen(false);
      } catch {
        showToast?.({ tone: "error", message: t("settings.appearance.backgroundError") });
      } finally { setArtBusy(false); }
      return;
    }
    const imageChanged = !!file || removed;
    const saved = file ? await background.upload(file) : removed ? await background.remove() : true;
    if (!saved) return;
    if (imageChanged) {
      setFile(null);
      setRemoved(false);
      setImageSaved(true);
    }
    const styleSaved = hasPreview && styleDirty ? await background.setStyle(selectedBlur, selectedVeil) : true;
    if (styleSaved) {
      if (hasPreview) onApply?.("default");
      setDialogOpen(false);
    }
  };

  return <>
    <button ref={trigger} type="button" className="appearance-theme-card glass-control min-w-0 text-left"
      aria-pressed={!!active} aria-haspopup="dialog" onClick={() => setDialogOpen(true)}>
      <span className="appearance-style-sample text-muted-foreground" data-style={sample ?? undefined} aria-hidden>
        {!sample && <Plus className="h-5 w-5" />}
      </span>
      <span className="appearance-theme-label text-ui-label">
        <span>{t("settings.appearance.custom")}</span>
        {active ? <Check className="h-3.5 w-3.5 shrink-0" aria-hidden /> : sample && <EditIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />}
      </span>
    </button>
    {background.loadError ? (
      <LocalToastViewport surface="catalog">
        <PersistentToast
          tone="error"
          message={t("settings.status.loadError")}
          action={{ label: t("common.retry"), run: background.retry }}
        />
      </LocalToastViewport>
    ) : null}
    <Dialog open={open} onOpenChange={setDialogOpen}>
      <DialogContent className="background-settings-dialog" showCloseButton={false}
        onCloseAutoFocus={event => {
          if (trigger.current?.isConnected) { event.preventDefault(); trigger.current.focus(); }
        }}>
        <DialogTitle>{t("settings.appearance.customStyle")}</DialogTitle>
        <fieldset className="grid min-w-0 gap-4" disabled={busy}>
          <SegmentedControl<Mode> mode="radio" ariaLabel={t("settings.appearance.style")} value={mode} onChange={setMode}
            className="w-full" itemClassName="flex-1" options={[
              { value: "texture", label: t("settings.appearance.texture") },
              { value: "wallpaper", label: t("settings.appearance.wallpaper") },
            ]} />
          <DialogDescription>{t(mode === "texture" ? "settings.appearance.customStyleHelp" : "settings.appearance.wallpaperHelp")}</DialogDescription>
          {mode === "texture" && <CustomStyle draft={draft} onChange={setDraft} setBusy={setArtBusy} />}
        </fieldset>
        {mode === "wallpaper" && <>
        <button type="button" className="background-settings-preview" data-has-image={hasPreview || undefined}
          disabled={busy || !background.ready} onClick={() => input.current?.click()}
          aria-label={t(hasPreview ? "settings.appearance.backgroundReplace" : "settings.appearance.backgroundChoose")}
          style={{
            ...(preview ? { backgroundImage: `url("${preview}")` } : {}),
            "--custom-background-blur": `${selectedBlur}px`,
            "--custom-background-tint": `${selectedVeil / 100}`,
          } as CSSProperties}>
          <BlurMorph contentKey={hasPreview ? "has-image" : "empty"} variant="block" className="pointer-events-none absolute inset-0 z-[1] flex items-center justify-center">
            {hasPreview ? (
              <>
                <span aria-hidden="true" className="pointer-events-none flex max-w-[85%] flex-col gap-1 px-4 pb-8 text-left">
                  <span className="text-[13px] font-medium leading-snug text-foreground">
                    {t("settings.appearance.backgroundSampleTitle", { defaultValue: "Sample conversation text" })}
                  </span>
                  <span className="text-[11.5px] leading-4 text-muted-foreground">
                    {t("settings.appearance.backgroundSampleBody", { defaultValue: "Check that messages stay easy to read over your background." })}
                  </span>
                </span>
                <span className="background-settings-preview-action pointer-events-auto">
                  <ImagePlus className="h-3.5 w-3.5" aria-hidden />
                  {t("settings.appearance.backgroundReplace")}
                </span>
              </>
            ) : <span className="background-settings-empty">
              <ImagePlusLargeIcon className="h-6 w-6" aria-hidden />
              <span>{t("settings.appearance.backgroundChoose")}</span>
            </span>}
          </BlurMorph>
        </button>
        <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(event) => {
          const next = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (next) {
            if (next.size > 6 * 1024 * 1024) { setFileError(true); return; }
            setFile(next); setRemoved(false); setFileError(false); setImageSaved(false); background.clearError();
          }
        }} />
        <AnimatedPresencePanel open={hasPreview} innerClassName="grid gap-4">
          <div className="background-blur-control">
            <div className="flex items-center justify-between gap-3">
              <label htmlFor={blurId} className="text-control-label">{t("settings.appearance.backgroundBlur")}</label>
              <output htmlFor={blurId} className="text-xs tabular-nums text-muted-foreground">
                <RollingNumber value={`${selectedBlur} px`} numericValue={selectedBlur} />
              </output>
            </div>
            <input id={blurId} type="range" min={0} max={20} step={1} value={selectedBlur} disabled={background.busy}
              style={{ "--slider-progress": `${selectedBlur * 5}%` } as CSSProperties}
              onChange={event => setSelectedBlur(Number(event.currentTarget.value))} />
          </div>
          <div className="background-blur-control">
            <div className="flex items-center justify-between gap-3">
              <label htmlFor={veilId} className="text-control-label">{t("settings.appearance.backgroundFade")}</label>
              <output htmlFor={veilId} className="text-xs tabular-nums text-muted-foreground">
                <RollingNumber value={`${selectedVeil}%`} numericValue={selectedVeil} />
              </output>
            </div>
            <input id={veilId} type="range" min={0} max={100} step={1} value={selectedVeil} disabled={background.busy}
              aria-describedby={lowFadeWarning ? fadeWarningId : undefined}
              style={{ "--slider-progress": `${selectedVeil}%` } as CSSProperties}
              onChange={event => setSelectedVeil(Number(event.currentTarget.value))} />
            {lowFadeWarning ? (
              <p id={fadeWarningId} role="status" className="text-[12px] leading-4 text-amber-700 dark:text-amber-300">
                {t("settings.appearance.backgroundLowFadeWarning", {
                  defaultValue: "Low background fade may make text harder to read.",
                })}
              </p>
            ) : null}
          </div>
        </AnimatedPresencePanel>
        {background.error ? (
          <LocalToastViewport surface="catalog">
            <PersistentToast
              tone="error"
              message={t(imageSaved ? "settings.appearance.backgroundPartialError" : "settings.appearance.backgroundError")}
              secondaryAction={{ label: t("common.dismiss"), run: background.clearError }}
            />
          </LocalToastViewport>
        ) : null}
        <AnimatedPresencePanel open={fileError}>
          <p role="alert" className="text-xs text-destructive">{t("settings.appearance.backgroundTooLarge")}</p>
        </AnimatedPresencePanel>
        </>}
        <DialogFooter className="background-settings-footer">
          <AnimatedPresencePanel open={mode === "wallpaper" && hasPreview} className="background-settings-remove">
            <Button type="button" variant="ghost" size="sm" disabled={background.busy}
              onClick={() => { setFile(null); setRemoved(true); setFileError(false); setImageSaved(false); background.clearError(); }}>
              {t("settings.appearance.backgroundRemove")}
            </Button>
          </AnimatedPresencePanel>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setDialogOpen(false)}>{t("settings.actions.cancel")}</Button>
          <Button type="button" size="sm" disabled={!canSave || busy} onClick={() => void save()}>{t(busy ? "settings.actions.saving" : "settings.actions.save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
