import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useReducer, useRef, type ReactNode } from "react";
import { useClient } from "@/providers/ClientProvider";
import { useObjectUrl } from "@/hooks/useObjectUrl";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { useThemeArtwork } from "@/hooks/useThemeArtwork";
import {
  clampBackgroundVeil,
  DEFAULT_BACKGROUND_BLUR,
  DEFAULT_BACKGROUND_VEIL,
  textureHeroOpacityFromVeil,
  textureOpacityFromVeil,
} from "@/lib/background-guardrails";
import { fetchWithTimeout } from "@/lib/http";

type LoadStatus = "loading" | "ready" | "error";
const initial = {
  image: null as Blob | null, style: { blur: DEFAULT_BACKGROUND_BLUR, veil: DEFAULT_BACKGROUND_VEIL }, busy: false, error: false,
  imageStatus: "loading" as LoadStatus, styleStatus: "loading" as LoadStatus,
};
type Patch = Partial<typeof initial>;
const BackgroundContext = createContext<ReturnType<typeof useBackgroundState> | null>(null);

export function useBackground() {
  return useContext(BackgroundContext);
}

function inRange(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;
}

function useBackgroundState() {
  const { client, token, getToken } = useClient();
  const hasToken = !!token;
  const [state, update] = useReducer((state: typeof initial, patch: Patch | "retry"): typeof initial => {
    if (patch !== "retry") return { ...state, ...patch };
    const { imageStatus, styleStatus } = state;
    if (imageStatus !== "error" && styleStatus !== "error") return state;
    return { ...state, imageStatus: imageStatus === "error" ? "loading" : imageStatus,
      styleStatus: styleStatus === "error" ? "loading" : styleStatus };
  }, initial);
  const { image, style, busy, error, imageStatus, styleStatus } = state;
  const versions = useRef({ image: 0, style: 0 }).current;

  const refresh = useCallback(() => {
    async function load(part: keyof typeof versions) {
      const version = ++versions[part];
      const status = `${part}Status` as const;
      try {
        const image = part === "image";
        const response = await fetchWithTimeout(image ? "/api/settings/background" : "/api/settings/background-style", {
          headers: { Authorization: `Bearer ${getToken()}` }, credentials: "same-origin", cache: "no-store",
        });
        if (!response.ok && !(image && response.status === 404)) throw new Error(`HTTP ${response.status}`);
        let patch: Patch;
        if (image) patch = { image: response.status === 404 ? null : await response.blob() };
        else {
          const value: unknown = await response.json();
          if (!value || typeof value !== "object" || !("blur" in value) || !("veil" in value)
            || !inRange(value.blur, 20) || !inRange(value.veil, 100)) throw new Error("Invalid background style");
          patch = { style: { blur: value.blur, veil: value.veil } };
        }
        if (versions[part] === version) update({ ...patch, [status]: "ready" });
      } catch {
        if (versions[part] === version) update({ [status]: "error" });
      }
    }
    update("retry");
    void load("image");
    void load("style");
  }, [getToken, versions]);

  useEffect(() => {
    if (!hasToken) return;
    refresh();
    return () => {
      versions.image++;
      versions.style++;
    };
  }, [hasToken, refresh, versions]);

  async function save<K extends keyof typeof versions>(part: K, value: typeof state[K], write: () => Promise<unknown>) {
    const version = ++versions[part];
    update({ [part]: value, busy: true, error: false });
    try {
      await write();
      return true;
    } catch {
      if (versions[part] === version) update({ [part]: state[part], error: true });
      return false;
    } finally {
      update({ busy: false });
    }
  }
  return {
    ...useThemeArtwork(), image, hasBackground: image !== null, ...style, busy, error,
    ready: imageStatus === "ready" && styleStatus === "ready",
    loadError: imageStatus === "error" || styleStatus === "error",
    retry: refresh,
    clearError: () => update({ error: false }),
    upload: (file: File) => save("image", file, () => client.uploadBackground(file)),
    remove: () => save("image", null, () => client.requestMutation("background.delete", {})),
    setStyle(blur: number, veil: number) {
      const next = { blur, veil };
      return save("style", next, () => client.requestMutation("background.style", next));
    },
  };
}

export function BackgroundProvider({ children }: { children: ReactNode }) {
  const background = useBackgroundState();
  const { artwork, blur, veil } = background;
  const imageUrl = useObjectUrl(background.image);
  const { themeStyle } = useLocalPreferences();
  const light = useObjectUrl(artwork?.light ?? null);
  const dark = useObjectUrl(artwork?.dark ?? null);

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (imageUrl) root.style.setProperty("--custom-background-image", `url("${imageUrl}")`);
    if (light) root.style.setProperty("--art-light", `url("${light}")`);
    if (dark) root.style.setProperty("--art-dark", `url("${dark}")`);
    if (themeStyle === "custom" && (light || dark)) {
      const textureVeil = clampBackgroundVeil(artwork?.veil ?? DEFAULT_BACKGROUND_VEIL);
      root.style.setProperty("--custom-texture-opacity", String(textureOpacityFromVeil(textureVeil)));
      root.style.setProperty("--custom-texture-hero-opacity", String(textureHeroOpacityFromVeil(textureVeil)));
      root.dataset.themeStyle = "custom";
    }
    else if (themeStyle === "paper" || themeStyle === "sunset") root.dataset.themeStyle = themeStyle;
    else if (themeStyle === "default" && imageUrl) root.dataset.customBackground = "";
    return () => {
      root.style.removeProperty("--art-light");
      root.style.removeProperty("--art-dark");
      root.style.removeProperty("--custom-texture-opacity");
      root.style.removeProperty("--custom-texture-hero-opacity");
      root.style.removeProperty("--custom-background-image");
      delete root.dataset.customBackground;
      delete root.dataset.themeStyle;
    };
  }, [imageUrl, themeStyle, light, dark, artwork?.veil]);

  useEffect(() => {
    const { style } = document.documentElement;
    const effectiveVeil = clampBackgroundVeil(veil);
    style.setProperty("--custom-background-blur", `${blur}px`);
    style.setProperty("--custom-background-tint", `${effectiveVeil / 100}`);
    return () => {
      style.removeProperty("--custom-background-blur");
      style.removeProperty("--custom-background-tint");
    };
  }, [blur, veil]);

  return <BackgroundContext.Provider value={background}>{children}</BackgroundContext.Provider>;
}
