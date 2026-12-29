import { useId, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { AnimatedPresencePanel, RollingNumber } from "@/components/ui/motion-primitives";
import { useObjectUrl } from "@/hooks/useObjectUrl";
import type { ThemeArtwork } from "@/hooks/useThemeArtwork";
import { ImagePlus, X } from "@/icons";
import {
  clampBackgroundVeil,
  DEFAULT_BACKGROUND_VEIL,
  LOW_FADE_WARNING_THRESHOLD,
  MAX_BACKGROUND_VEIL,
  MIN_BACKGROUND_VEIL,
  textureOpacityFromVeil,
} from "@/lib/background-guardrails";

async function staticImage(file: File) {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error("Unsupported image");
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas unavailable");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(), "image/webp", 0.92);
    });
  } finally {
    bitmap.close();
  }
}

function ArtworkInput({ mode, label, image, opacity, onChange, setBusy }: {
  mode: "light" | "dark";
  label: string;
  image: Blob | null;
  opacity: number;
  onChange: (next: Blob | null) => void;
  setBusy: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const url = useObjectUrl(image);
  const [error, setError] = useState("");
  const choose = async (file: File) => {
    if (file.size > 6 * 1024 * 1024) return setError(t("settings.appearance.backgroundTooLarge"));
    setBusy(true);
    try {
      onChange(await staticImage(file));
      setError("");
    } catch {
      setError(t("settings.appearance.invalidArtwork"));
    } finally { setBusy(false); }
  };
  return <div className="grid min-w-0 gap-2">
    <div className="relative">
      <button type="button" className="artwork-preview" data-mode={mode} data-has-image={url ? "true" : undefined}
        aria-label={`${label}, ${t(url ? "settings.appearance.backgroundReplace" : "settings.appearance.backgroundChoose")}`}
        onClick={() => input.current?.click()}>
        {url ? <>
          <img className="artwork-preview-image" src={url} alt="" style={{ opacity }} />
          <span aria-hidden="true" className="artwork-preview-sample">
            <span className="artwork-preview-sample-title">
              {t("settings.appearance.backgroundSampleTitle", { defaultValue: "Sample conversation text" })}
            </span>
            <span className="artwork-preview-sample-body">
              {t("settings.appearance.backgroundSampleBody", { defaultValue: "Check that messages stay easy to read over your background." })}
            </span>
          </span>
        </> : <ImagePlus className="h-5 w-5" />}
      </button>
      {url && <Button type="button" variant="secondary" size="icon" className="absolute end-1 top-1 z-[1] h-7 w-7 rounded-full"
        aria-label={`${label}, ${t("settings.appearance.backgroundRemove")}`} onClick={() => { onChange(null); setError(""); }}>
        <X className="h-3.5 w-3.5" />
      </Button>}
    </div>
    <input ref={input} hidden type="file" accept="image/png,image/jpeg,image/webp" onChange={event => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = "";
      if (file) void choose(file);
    }} />
    <span className="text-ui-label">{label}</span>
    {error && <span role="alert" className="text-xs text-destructive">{error}</span>}
  </div>;
}

export function CustomStyle({ draft, onChange, setBusy, busy = false }: {
  draft: ThemeArtwork; onChange: (draft: ThemeArtwork) => void; setBusy: (busy: boolean) => void; busy?: boolean;
}) {
  const { t } = useTranslation();
  const veilId = useId();
  const fadeWarningId = useId();
  const hasArtwork = Boolean(draft.light || draft.dark);
  const veil = clampBackgroundVeil(draft.veil ?? DEFAULT_BACKGROUND_VEIL);
  const opacity = textureOpacityFromVeil(veil);
  const lowFadeWarning = hasArtwork && veil < LOW_FADE_WARNING_THRESHOLD;
  const sliderProgress = ((veil - MIN_BACKGROUND_VEIL) * 100) / (MAX_BACKGROUND_VEIL - MIN_BACKGROUND_VEIL);

  return <div className="grid min-w-0 gap-4">
    <div className="grid min-w-0 grid-cols-2 items-start gap-3">
      {(["light", "dark"] as const).map(mode => <ArtworkInput key={mode} mode={mode} label={t(`settings.values.${mode}`)}
        image={draft[mode]} opacity={opacity} setBusy={setBusy}
        onChange={image => onChange({ ...draft, [mode]: image })} />)}
    </div>
    <AnimatedPresencePanel open={hasArtwork} innerClassName="grid gap-3">
      <div className="background-blur-control">
        <div className="flex items-center justify-between gap-3">
          <label htmlFor={veilId} className="text-control-label">{t("settings.appearance.backgroundFade")}</label>
          <output htmlFor={veilId} className="text-xs tabular-nums text-muted-foreground">
            <RollingNumber value={`${veil}%`} numericValue={veil} />
          </output>
        </div>
        <input
          id={veilId}
          type="range"
          min={MIN_BACKGROUND_VEIL}
          max={MAX_BACKGROUND_VEIL}
          step={1}
          value={veil}
          disabled={busy}
          aria-describedby={lowFadeWarning ? fadeWarningId : undefined}
          style={{ "--slider-progress": `${sliderProgress}%` } as CSSProperties}
          onChange={event => onChange({ ...draft, veil: clampBackgroundVeil(Number(event.currentTarget.value)) })}
        />
        {lowFadeWarning && (
          <p id={fadeWarningId} role="status" className="text-[12px] leading-4 text-amber-700 dark:text-amber-300">
            {t("settings.appearance.backgroundLowFadeWarning", {
              defaultValue: "Low background fade may make text harder to read.",
            })}
          </p>
        )}
      </div>
    </AnimatedPresencePanel>
  </div>;
}
