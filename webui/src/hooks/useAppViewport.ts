import { useLayoutEffect } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { isNativeRuntime } from "@/lib/runtime";

export function useAppViewport() {
  const touch = useMediaQuery("(any-pointer: coarse)");
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const root = document.getElementById("root");
    if (!touch || !viewport || !root || isNativeRuntime()) return;
    const viewportStyle = document.documentElement.style;

    const update = () => {
      // Pinch zoom shrinks the visual viewport without changing the layout viewport.
      if (viewport.scale !== 1) return;
      viewportStyle.setProperty("--app-viewport-height", `${viewport.height}px`);
      // WebKit can report a negative offset after rotating a PWA with an input focused.
      viewportStyle.setProperty("--app-viewport-top", `${Math.max(0, viewport.offsetTop)}px`);
      root.classList.add("visual-viewport");
      root.classList.toggle("short-visual-viewport", viewport.height < 240);
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      root.classList.remove("visual-viewport");
      root.classList.remove("short-visual-viewport");
      viewportStyle.removeProperty("--app-viewport-height");
      viewportStyle.removeProperty("--app-viewport-top");
    };
  }, [touch]);
}
