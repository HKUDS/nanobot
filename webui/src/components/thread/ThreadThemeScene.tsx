import { useEffect, useRef } from "react";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useThemeValue } from "@/hooks/useTheme";

import type { SunsetPaintHandle } from "./sunset";

function Sunset({ reading }: { reading: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const readingRef = useRef(reading);
  const handleRef = useRef<SunsetPaintHandle | null>(null);
  const theme = useThemeValue();
  useEffect(() => {
    const canvas = ref.current!;
    const controller = new AbortController();
    const { signal } = controller;
    handleRef.current = null;
    delete canvas.dataset.fallback;
    import("./sunset").then(async ({ paintSunset }) => {
      if (signal.aborted) return;
      const handle = await paintSunset(canvas, theme === "dark", readingRef.current, signal);
      if (signal.aborted || !handle) return;
      handleRef.current = handle;
      handle.setReading(readingRef.current);
    }).catch(() => {
      if (!signal.aborted) canvas.dataset.fallback = "";
    });
    return () => {
      handleRef.current = null;
      controller.abort();
    };
  }, [theme]);
  useEffect(() => {
    readingRef.current = reading;
    handleRef.current?.setReading(reading);
  }, [reading]);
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
