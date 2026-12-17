import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useClient } from "@/providers/ClientProvider";
import { useObjectUrl } from "@/hooks/useObjectUrl";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { fetchWithTimeout } from "@/lib/http";

export const TILE_WIDTH = { min: 16, max: 512, initial: 96 };

type BackgroundStyle = { blur: number; veil: number; tileWidth?: number };

interface BackgroundContextValue extends BackgroundStyle {
  hasBackground: boolean;
  image: Blob | null;
  setStyle: (style: BackgroundStyle) => Promise<boolean>;
  busy: boolean;
  ready: boolean;
  loadError: boolean;
  retry: () => void;
  error: boolean;
  upload: (file: File) => Promise<boolean>;
  remove: () => Promise<boolean>;
  clearError: () => void;
}

const BackgroundContext = createContext<BackgroundContextValue | null>(null);

export function useBackground() {
  return useContext(BackgroundContext);
}

export function BackgroundProvider({ children }: { children: ReactNode }) {
  const { client, token, getToken } = useClient();
  const hasToken = !!token;
  const [image, setImage] = useState<Blob | null>(null);
  const imageUrl = useObjectUrl(image);
  const { themeStyle } = useLocalPreferences();
  const [style, setStyleState] = useState<BackgroundStyle>({ blur: 5, veil: 88 });
  const { blur, veil, tileWidth } = style;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [imageStatus, setImageStatus] = useState<"loading" | "ready" | "error">("loading");
  const [styleStatus, setStyleStatus] = useState<"loading" | "ready" | "error">("loading");
  const versions = useRef({ image: 0, style: 0 });

  const loadImage = useCallback(async () => {
    const version = ++versions.current.image;
    setImageStatus(current => current === "error" ? "loading" : current);
    try {
      const response = await fetchWithTimeout("/api/settings/background", {
        headers: { Authorization: `Bearer ${getToken()}` }, credentials: "same-origin", cache: "no-store",
      });
      if (!response.ok && response.status !== 404) throw new Error(`HTTP ${response.status}`);
      const next = response.status === 404 ? null : await response.blob();
      if (versions.current.image === version) { setImage(next); setImageStatus("ready"); }
    } catch {
      if (versions.current.image === version) setImageStatus("error");
    }
  }, [getToken]);

  const loadStyle = useCallback(async () => {
    const version = ++versions.current.style;
    setStyleStatus(current => current === "error" ? "loading" : current);
    try {
      const response = await fetchWithTimeout("/api/settings/background-style", {
        headers: { Authorization: `Bearer ${getToken()}` }, credentials: "same-origin", cache: "no-store",
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const value: unknown = await response.json();
      if (!value || typeof value !== "object" || !("blur" in value) || !("veil" in value)
        || typeof value.blur !== "number" || !Number.isInteger(value.blur) || value.blur < 0 || value.blur > 20
        || typeof value.veil !== "number" || !Number.isInteger(value.veil) || value.veil < 0 || value.veil > 100) {
        throw new Error("Invalid background style");
      }
      const width = "tileWidth" in value ? value.tileWidth : undefined;
      if (width !== undefined && (typeof width !== "number" || !Number.isInteger(width)
        || width < TILE_WIDTH.min || width > TILE_WIDTH.max)) throw new Error("Invalid tile width");
      if (versions.current.style === version) {
        setStyleState({ blur: value.blur, veil: value.veil, tileWidth: width });
        setStyleStatus("ready");
      }
    } catch {
      if (versions.current.style === version) setStyleStatus("error");
    }
  }, [getToken]);

  const refresh = useCallback(() => { void loadImage(); void loadStyle(); }, [loadImage, loadStyle]);

  useEffect(() => {
    if (!hasToken) return;
    refresh();
    return () => {
      versions.current.image++; versions.current.style++;
    };
  }, [hasToken, refresh]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    // Keep the uploaded image available for its thumbnail while a local style is active.
    if (imageUrl) root.style.setProperty("--custom-background-image", `url("${imageUrl}")`);
    if (tileWidth) root.style.setProperty("--custom-tile-width", `${tileWidth}px`);
    if (themeStyle !== "default") root.dataset.themeStyle = themeStyle;
    else if (imageUrl && styleStatus === "ready") {
      if (tileWidth) root.dataset.themeStyle = "texture";
      else root.dataset.customBackground = "";
    }
    return () => {
      root.style.removeProperty("--custom-background-image");
      root.style.removeProperty("--custom-tile-width");
      delete root.dataset.customBackground;
      delete root.dataset.themeStyle;
    };
  }, [imageUrl, themeStyle, tileWidth, styleStatus]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--custom-background-blur", `${blur}px`);
    root.style.setProperty("--custom-background-tint", `${veil / 100}`);
    return () => {
      root.style.removeProperty("--custom-background-blur");
      root.style.removeProperty("--custom-background-tint");
    };
  }, [blur, veil]);

  const saveImage = async (next: File | null) => {
    setBusy(true); setError(false);
    const version = ++versions.current.image;
    setImage(next);
    try {
      if (next) await client.uploadBackground(next);
      else await client.requestMutation("background.delete", {});
      return true;
    } catch {
      if (versions.current.image === version) { setImage(image); setError(true); }
      return false;
    } finally { setBusy(false); }
  };
  const setStyle = async (next: BackgroundStyle) => {
    setBusy(true); setError(false);
    const version = ++versions.current.style;
    setStyleState(next);
    try {
      await client.requestMutation("background.style", next);
      return true;
    } catch {
      if (versions.current.style === version) { setStyleState(style); setError(true); }
      return false;
    } finally { setBusy(false); }
  };
  return <BackgroundContext.Provider value={{ hasBackground: image !== null, image, ...style, setStyle, busy,
    ready: imageStatus === "ready" && styleStatus === "ready", loadError: imageStatus === "error" || styleStatus === "error",
    retry: refresh, error, upload: saveImage, remove: () => saveImage(null), clearError: () => setError(false) }}>
    {children}
  </BackgroundContext.Provider>;
}
