import { useId, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import { Check, EditIcon, ImagePlus, ImagePlusLargeIcon, Plus, X } from "@/icons";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { LocalToastViewport, PersistentToast, useToast } from "@/components/ui/toast";
import type { ThemeArtwork } from "@/hooks/useThemeArtwork";
import { AnimatedPresencePanel, BlurMorph, RollingNumber } from "@/components/ui/motion-primitives";
import { useUnsavedDialogGuard } from "@/components/settings/shared/useUnsavedDialogGuard";
import { useBackground } from "@/providers/BackgroundProvider";
import { useObjectUrl } from "@/hooks/useObjectUrl";
const LOW_FADE_WARNING_THRESHOLD = 50;
type Mode = "texture" | "wallpaper";
const EMPTY_ART = { light: null, dark: null };
const MAX_BG_BYTES = 6 * 1024 * 1024;
const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp";
async function staticImage(file: File) {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error("Unsupported image");
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(), "image/webp", 0.92);
    });
  } finally { bitmap.close(); }
}
function ArtworkInput({ label, image, onChange, setBusy }: {
  label: string; image: Blob | null; onChange: (next: Blob | null) => void; setBusy: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const url = useObjectUrl(image);
  const [error, setError] = useState("");
  const choose = async (file: File) => {
    if (file.size > MAX_BG_BYTES) return setError(t("settings.appearance.backgroundTooLarge"));
    setBusy(true);
    try { onChange(await staticImage(file)); setError(""); }
    catch { setError(t("settings.appearance.invalidArtwork")); }
    finally { setBusy(false); }
  };
  return <div className="grid min-w-0 gap-2">
    <div className="relative">
      <button type="button" className="artwork-preview" onClick={() => input.current?.click()}
        aria-label={`${label}, ${t(url ? "settings.appearance.backgroundReplace" : "settings.appearance.backgroundChoose")}`}>
        {url ? <img className="h-full w-full object-cover" src={url} alt="" /> : <ImagePlus className="h-5 w-5" />}
      </button>
      {url && <Button type="button" variant="secondary" size="icon" className="absolute end-1 top-1 h-7 w-7 rounded-full"
        aria-label={`${label}, ${t("settings.appearance.backgroundRemove")}`} onClick={() => { onChange(null); setError(""); }}>
        <X className="h-3.5 w-3.5" />
      </Button>}
    </div>
    <input ref={input} hidden type="file" accept={IMAGE_ACCEPT} onChange={e => {
      const file = e.currentTarget.files?.[0];
      e.currentTarget.value = "";
      if (file) void choose(file);
    }} />
    <span className="text-ui-label">{label}</span>
    {error && <span role="alert" className="text-xs text-destructive">{error}</span>}
  </div>;
}
export function BackgroundSettings({ active, onApply }: {
  active?: Mode | null; onApply?: (style: "default" | "custom" | "plain") => void;
}) {
  const { t } = useTranslation();
  const at = (k: string, defaultValue?: string) => t(`settings.appearance.${k}`, defaultValue ? { defaultValue } : undefined);
  const showToast = useToast();
  const [mode, setMode] = useState<Mode>("texture");
  const [draft, setDraft] = useState<ThemeArtwork>(EMPTY_ART);
  const [artBusy, setArtBusy] = useState(false);
  const background = useBackground();
  const input = useRef<HTMLInputElement>(null);
  const blurId = useId(), veilId = useId(), fadeWarningId = useId();
  const [open, setOpen] = useState(false);
  const [wallpaper, setWallpaper] = useState<File | "removed" | "saved" | null>(null);
  const [fileError, setFileError] = useState(false);
  const [selectedBlur, setSelectedBlur] = useState(5);
  const [selectedVeil, setSelectedVeil] = useState(88);
  const file = typeof wallpaper === "string" ? null : wallpaper;
  const removed = wallpaper === "removed";
  const preview = useObjectUrl(removed ? null : file ?? background?.image ?? null);
  const hasPreview = !!file || (Boolean(background?.hasBackground) && !removed);
  const styleDirty = Boolean(background) && (selectedBlur !== background!.blur || selectedVeil !== background!.veil);
  const busy = Boolean(background?.busy) || artBusy;
  const sample = active ?? (background?.artwork ? "texture" : background?.hasBackground ? "wallpaper" : null);
  const artwork = background?.artwork ?? EMPTY_ART;
  const artChanged = draft.light !== artwork.light || draft.dark !== artwork.dark;
  const dirty = open && (artChanged || !!file || removed || (hasPreview && styleDirty));
  const changeImage = (next: File | "removed" | null) => { setWallpaper(next); setFileError(false); background?.clearError(); };
  const setDialogOpen = (next: boolean) => {
    if (!background || busy) return;
    setOpen(next);
    if (next) setMode(sample ?? "texture");
    setDraft(next ? artwork : EMPTY_ART);
    setSelectedBlur(background.blur); setSelectedVeil(background.veil);
    changeImage(null);
  };
  const dismissGuard = useUnsavedDialogGuard({ dirty, busy, onDiscard: () => setDialogOpen(false) });
  if (!background) return null;
  const imageLabel = at(hasPreview ? "backgroundReplace" : "backgroundChoose");
  const lowFadeWarning = hasPreview && selectedVeil < LOW_FADE_WARNING_THRESHOLD;
  const SampleIcon = active ? Check : EditIcon;
  const texture = mode === "texture";
  const canSave = texture ? artChanged || (active !== mode && !!background.artwork)
    : background.ready && (hasPreview ? !!preview && (!!file || styleDirty || active !== mode) : removed && background.hasBackground);
  const save = async () => {
    if (texture) {
      setArtBusy(true);
      try {
        if (artChanged) await background.saveArtwork(draft);
        if (draft.light || draft.dark) onApply?.("custom");
        else if (active === mode) onApply?.("plain");
        setDialogOpen(false);
      } catch { showToast?.({ tone: "error", message: at("backgroundError") }); }
      finally { setArtBusy(false); }
      return;
    }
    if (file || removed) {
      const saved = file ? await background.upload(file) : await background.remove();
      if (!saved) return;
      setWallpaper("saved");
    }
    if (hasPreview && styleDirty && !(await background.setStyle(selectedBlur, selectedVeil))) return;
    if (hasPreview) onApply?.("default");
    setDialogOpen(false);
  };
  const errorToast = (props: Pick<ComponentProps<typeof PersistentToast>, "message" | "action" | "secondaryAction">) => <LocalToastViewport surface="catalog"><PersistentToast tone="error" {...props} /></LocalToastViewport>;
  const sliders = [
    { id: blurId, label: "backgroundBlur", value: selectedBlur, set: setSelectedBlur, max: 20, unit: " px" },
    { id: veilId, label: "backgroundFade", value: selectedVeil, set: setSelectedVeil, max: 100, unit: "%", warn: lowFadeWarning },
  ];
  return <>
    <Dialog open={open} onOpenChange={next => next ? setDialogOpen(true) : dismissGuard.requestDismiss()}>
      <DialogTrigger className="appearance-theme-card glass-control min-w-0 text-start" aria-pressed={!!active}>
        <span className="appearance-style-sample text-muted-foreground" data-style={sample ?? undefined} aria-hidden>
          {!sample && <Plus className="h-5 w-5" />}
        </span>
        <span className="appearance-theme-label text-ui-label">
          <span>{at("custom")}</span>
          {sample && <SampleIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />}
        </span>
      </DialogTrigger>
      {background.loadError ? errorToast({ message: t("settings.status.loadError"), action: { label: t("common.retry"), run: background.retry } }) : null}
      <DialogContent className="background-settings-dialog" showCloseButton={false}
        onEscapeKeyDown={e => { dismissGuard.guardEvent(e); }} onPointerDownOutside={e => { dismissGuard.guardEvent(e); }}>
        <DialogTitle>{at("customStyle")}</DialogTitle>
        <fieldset className="grid min-w-0 gap-4" disabled={busy}>
          <SegmentedControl<Mode> mode="radio" ariaLabel={at("style")} value={mode} onChange={setMode} className="w-full" itemClassName="flex-1"
            options={[{ value: "texture", label: at("texture") }, { value: "wallpaper", label: at("wallpaper") }]} />
          <DialogDescription>{at(texture ? "customStyleHelp" : "wallpaperHelp")}</DialogDescription>
          {texture && <div className="grid min-w-0 grid-cols-2 items-start gap-3">
            {(["light", "dark"] as const).map(m => <ArtworkInput key={m} label={t(`settings.values.${m}`)}
              image={draft[m]} setBusy={setArtBusy} onChange={img => setDraft({ ...draft, [m]: img })} />)}
          </div>}
        </fieldset>
        {!texture && <>
          <button type="button" className="background-settings-preview" data-has-image={hasPreview || undefined}
            disabled={busy || !background.ready} onClick={() => input.current?.click()} aria-label={imageLabel}
            style={{ ...(preview ? { backgroundImage: `url("${preview}")` } : {}), "--custom-background-blur": `${selectedBlur}px`, "--custom-background-tint": `${selectedVeil / 100}` } as CSSProperties}>
            <BlurMorph contentKey={hasPreview ? "has-image" : "empty"} variant="block" className="pointer-events-none absolute inset-0 z-[1] flex items-center justify-center">
              {hasPreview ? <>
                <span aria-hidden="true" className="pointer-events-none flex max-w-[85%] flex-col gap-1 px-4 pb-8 text-start">
                  <span className="text-[13px] font-medium leading-snug text-foreground">{at("backgroundSampleTitle", "Sample conversation text")}</span>
                  <span className="text-[11.5px] leading-4 text-muted-foreground">{at("backgroundSampleBody", "Check that messages stay easy to read over your background.")}</span>
                </span>
                <span className="background-settings-preview-action pointer-events-auto"><ImagePlus className="h-3.5 w-3.5" aria-hidden />{imageLabel}</span>
              </> : <span className="background-settings-empty"><ImagePlusLargeIcon className="h-6 w-6" aria-hidden /><span>{imageLabel}</span></span>}
            </BlurMorph>
          </button>
          <input ref={input} type="file" accept={IMAGE_ACCEPT} hidden onChange={e => {
            const next = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (!next) return;
            if (next.size > MAX_BG_BYTES) setFileError(true); else changeImage(next);
          }} />
          <AnimatedPresencePanel open={hasPreview} innerClassName="grid gap-4">
            {sliders.map(({ id, label, value, set, max, unit, warn }) => <div key={id} className="background-blur-control">
                <div className="flex items-center justify-between gap-3">
                  <label htmlFor={id} className="text-control-label">{at(label)}</label>
                  <output htmlFor={id} className="text-xs tabular-nums text-muted-foreground"><RollingNumber value={`${value}${unit}`} numericValue={value} /></output>
                </div>
                <input id={id} type="range" min={0} max={max} step={1} value={value} disabled={background.busy}
                  aria-describedby={warn ? fadeWarningId : undefined}
                  style={{ "--slider-progress": `${value * 100 / max}%` } as CSSProperties}
                  onChange={e => set(Number(e.currentTarget.value))} />
                {warn && <p id={fadeWarningId} role="status" className="text-[12px] leading-4 text-amber-700 dark:text-amber-300">
                  {at("backgroundLowFadeWarning", "Low background fade may make text harder to read.")}
                </p>}
              </div>)}
          </AnimatedPresencePanel>
          {background.error ? errorToast({
            message: at(wallpaper === "saved" ? "backgroundPartialError" : "backgroundError"),
            secondaryAction: { label: t("common.dismiss"), run: background.clearError },
          }) : null}
          <AnimatedPresencePanel open={fileError}>
            <p role="alert" className="text-xs text-destructive">{at("backgroundTooLarge")}</p>
          </AnimatedPresencePanel>
        </>}
        <DialogFooter className="background-settings-footer">
          <AnimatedPresencePanel open={!texture && hasPreview} className="background-settings-remove">
            <Button type="button" variant="ghost" size="sm" disabled={background.busy} onClick={() => changeImage("removed")}>{at("backgroundRemove")}</Button>
          </AnimatedPresencePanel>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setDialogOpen(false)}>{t("settings.actions.cancel")}</Button>
          <Button type="button" size="sm" disabled={!canSave || busy} onClick={() => void save()}>{t(busy ? "settings.actions.saving" : "settings.actions.save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    {dismissGuard.confirmation}
  </>;
}
