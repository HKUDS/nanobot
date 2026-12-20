import { useEffect, useRef, useState } from "react";

export type ThemeArtwork = { light: Blob | null; dark: Blob | null };
const STORE = "nanobot-webui.theme-artwork";

// Keep both variants in one transaction and out of the synchronous preferences store.
function artworkRecord(next?: ThemeArtwork): Promise<ThemeArtwork | null> {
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
        if (next.light || next.dark) store.put(next, "custom");
        else store.delete("custom");
      }
      tx.oncomplete = () => resolve(next ?? read?.result ?? null);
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
    await artworkRecord(next);
    revision.current++;
    setArtwork(next.light || next.dark ? next : null);
    channel.current?.postMessage("changed");
  };
  return { artwork, saveArtwork };
}
