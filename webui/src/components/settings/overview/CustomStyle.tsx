import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useObjectUrl } from "@/hooks/useObjectUrl";
import type { ThemeArtwork } from "@/hooks/useThemeArtwork";
import { ImagePlus, X } from "@/icons";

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

function ArtworkInput({ label, image, onChange, setBusy }: {
  label: string; image: Blob | null; onChange: (next: Blob | null) => void; setBusy: (busy: boolean) => void;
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
      <button type="button" className="artwork-preview" aria-label={`${label}, ${t(url ? "settings.appearance.backgroundReplace" : "settings.appearance.backgroundChoose")}`}
        onClick={() => input.current?.click()}>
        {url ? <img className="h-full w-full object-cover" src={url} alt="" /> : <ImagePlus className="h-5 w-5" />}
      </button>
      {url && <Button type="button" variant="secondary" size="icon" className="absolute end-1 top-1 h-7 w-7 rounded-full"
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

export function CustomStyle({ draft, onChange, setBusy }: {
  draft: ThemeArtwork; onChange: (draft: ThemeArtwork) => void; setBusy: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  return <div className="grid min-w-0 grid-cols-2 items-start gap-3">
    {(["light", "dark"] as const).map(mode => <ArtworkInput key={mode} label={t(`settings.values.${mode}`)}
      image={draft[mode]} setBusy={setBusy} onChange={image => onChange({ ...draft, [mode]: image })} />)}
  </div>;
}
