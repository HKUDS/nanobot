import { createContext, useContext, type ForwardedRef } from "react";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { cn } from "@/lib/utils";
import { floatingSurfaceClassName, floatingSurfaceMotionClassName } from "./floating-surface";

export const FloatingPortalContext = createContext<HTMLElement | null>(null);
export const useFloatingPortal = () => useContext(FloatingPortalContext);

export function useFloatingLayer(
  kind: "dialog" | "overlay", ref: ForwardedRef<HTMLDivElement>, size: string,
  className?: string, portal?: HTMLElement | null, motion = floatingSurfaceMotionClassName,
) {
  const inherited = useFloatingPortal();
  const surfaceRef = useOverlaySurfaceRef(kind, ref);
  return {
    container: portal ?? inherited ?? undefined,
    surface: { ref: surfaceRef, className: cn(floatingSurfaceClassName, motion, size, className) },
  };
}
