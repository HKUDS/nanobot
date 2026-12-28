import { useLayoutEffect } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { isNativeRuntime } from "@/lib/runtime";

const SCALE_EPSILON = 0.01;
const ZOOM_HEIGHT_DEADBAND = 2;

export function useAppViewport() {
  const touch = useMediaQuery("(any-pointer: coarse)");
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const root = document.getElementById("root");
    if (!touch || !viewport || !root || isNativeRuntime()) return;
    const viewportStyle = document.documentElement.style;
    let appliedHeight: number | null = null;
    let appliedTop: number | null = null;

    const update = () => {
      const scale = Number.isFinite(viewport.scale) && viewport.scale > 0 ? viewport.scale : 1;
      const zoomed = Math.abs(scale - 1) > SCALE_EPSILON;
      // Pinch zoom shrinks visualViewport.height proportionally to scale without changing layout height;
      // scale it back to layout CSS pixels and ignore subpixel jitter so keyboard/orientation changes
      // still update while pinch-zoom gestures avoid layout thrashing.
      const rawHeight = zoomed ? Math.round(viewport.height * scale) : viewport.height;
      const nextHeight = zoomed && appliedHeight !== null && Math.abs(rawHeight - appliedHeight) <= ZOOM_HEIGHT_DEADBAND
        ? appliedHeight
        : rawHeight;
      // WebKit can report a negative offset after rotating a PWA with an input focused.
      const rawTop = Math.max(0, viewport.offsetTop);
      // Do not chase pinch-zoom pan offsets, but let a previously raised top offset return toward 0.
      const nextTop = zoomed ? (appliedTop === null ? 0 : Math.min(appliedTop, rawTop)) : rawTop;

      if (nextHeight !== appliedHeight) {
        appliedHeight = nextHeight;
        viewportStyle.setProperty("--app-viewport-height", `${nextHeight}px`);
        root.classList.toggle("short-visual-viewport", nextHeight < 240);
      }
      if (nextTop !== appliedTop) {
        appliedTop = nextTop;
        viewportStyle.setProperty("--app-viewport-top", `${nextTop}px`);
      }
      root.classList.add("visual-viewport");
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      root.classList.remove("visual-viewport");
      root.classList.remove("short-visual-viewport");
      viewportStyle.removeProperty("--app-viewport-height");
      viewportStyle.removeProperty("--app-viewport-top");
    };
  }, [touch]);
}
