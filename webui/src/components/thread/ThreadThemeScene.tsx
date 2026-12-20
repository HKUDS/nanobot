import { useEffect, useRef } from "react";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useThemeValue } from "@/hooks/useTheme";

function Sunset({ reading }: { reading: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const theme = useThemeValue();
  useEffect(() => {
    const canvas = ref.current!;
    const controller = new AbortController();
    const { signal } = controller;
    delete canvas.dataset.fallback;
    import("./sunset").then(({ paintSunset }) => {
      if (!signal.aborted) return paintSunset(canvas, theme === "dark", reading, signal);
    }).catch(() => {
      if (!signal.aborted) canvas.dataset.fallback = "";
    });
    return () => controller.abort();
  }, [theme, reading]);
  return <>
    {theme === "dark" && <>
      <span className="theme-sunset-glow" />
      <span className="theme-sunset-clouds theme-sunset-clouds-high" />
      <span className="theme-sunset-ridge-far" />
      <span className="theme-sunset-clouds theme-sunset-clouds-valley" />
      <span className="theme-sunset-ridge-near" />
    </>}
    <canvas key={theme} ref={ref} data-sunset={theme} />
  </>;
}

export function ThreadThemeScene({ reading = false }: { reading?: boolean }) {
  const { themeStyle } = useLocalPreferences();
  const reduce = useMediaQuery("(prefers-reduced-motion: reduce), (forced-colors: active), (prefers-contrast: more), (prefers-reduced-transparency: reduce)");
  if (reduce || (themeStyle !== "sunset" && themeStyle !== "paper")) return null;
  return (
    <div className="theme-scene" aria-hidden="true" data-scene={reading ? "reading" : "hero"}>
      {themeStyle === "sunset" ? <Sunset reading={reading} /> : <>
        <span className="theme-paper-beam" />
        <span className="theme-paper-glow" />
        <span className="theme-paper-canopy" />
        <span className="theme-paper-leaves" />
      </>}
    </div>
  );
}
