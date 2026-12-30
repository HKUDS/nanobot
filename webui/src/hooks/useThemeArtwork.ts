import { useEffect, useRef, useState } from "react";
import { clampBackgroundVeil, DEFAULT_BACKGROUND_VEIL } from "@/lib/background-guardrails";

export type ThemeArtwork = { light: Blob | null; dark: Blob | null; veil: number };
const STORE = "nanobot-webui.theme-artwork";

function normalizeArtwork(value: Partial<ThemeArtwork> | null | undefined): ThemeArtwork | null {
  if (!value || (!value.light && !value.dark)) return null;
  return {
    light: value.light ?? null,
    dark: value.dark ?? null,
    veil: clampBackgroundVeil(value.veil ?? DEFAULT_BACKGROUND_VEIL),
  };
}

function artworkRecord(next?: ThemeArtwork): Promise<ThemeArtwork | null> {
  const normalized = next ? normalizeArtwork(next) : undefined;
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(STORE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("styles");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("styles", next ? "readwrite" : "readonly");
      const store = tx.objectStore("styles");
      const read = next ? null : store.get("custom");
      if (next) {
        if (normalized) store.put(normalized, "custom");
        else store.delete("custom");
      }
      tx.oncomplete = () => resolve(next ? normalized ?? null : normalizeArtwork(read?.result));
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}

export function useThemeArtwork() {
  const [artwork, setArtwork] = useState<ThemeArtwork | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const revision = useRef(0);
  useEffect(() => {
    const load = async () => {
      const version = ++revision.current;
      const value = await artworkRecord().catch(() => null);
      if (version === revision.current) setArtwork(value);
    };
    void load();
    if (typeof BroadcastChannel !== "undefined") {
      channel.current = new BroadcastChannel(STORE);
      channel.current.onmessage = load;
    }
    return () => {
      revision.current++;
      channel.current?.close();
      channel.current = null;
    };
  }, []);

  const saveArtwork = async (next: ThemeArtwork) => {
    const saved = await artworkRecord(next);
    revision.current++;
    setArtwork(saved);
    channel.current?.postMessage("changed");
  };
  return { artwork, saveArtwork };
}
