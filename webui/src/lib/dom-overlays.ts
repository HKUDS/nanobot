import { useCallback, useEffect, useRef, type ForwardedRef, type RefCallback } from "react";
import { attachLiquidGlass } from "@/lib/liquid-glass";

type OverlayKind = "dialog" | "overlay" | "popup";
const surfaces = new Map<HTMLElement, OverlayKind>();

// Track the content node's presence, not the owner's open prop: Radix can keep
// closed content mounted through its exit animation.
export function useOverlaySurfaceRef<T extends HTMLElement>(
  kind: OverlayKind,
  forwardedRef?: ForwardedRef<T>,
): RefCallback<T> {
  const current = useRef<T | null>(null);
  const cleanupGlass = useRef<(() => void) | null>(null);
  const forwardedRefLatest = useRef(forwardedRef);
  forwardedRefLatest.current = forwardedRef;

  useEffect(() => () => {
    cleanupGlass.current?.();
    cleanupGlass.current = null;
  }, []);

  return useCallback((node) => {
    cleanupGlass.current?.();
    cleanupGlass.current = null;
    if (current.current) surfaces.delete(current.current);
    current.current = node;
    if (node) {
      surfaces.set(node, kind);
      if (!node.classList.contains("bg-transparent")) {
        const refract = node.dataset.lgRefract !== "off";
        if (node.classList.contains("liquid-glass-panel")) {
          cleanupGlass.current = attachLiquidGlass(node, { rim: "diagonal", refract });
        } else if (node.classList.contains("liquid-glass-capsule")) {
          cleanupGlass.current = attachLiquidGlass(node, { rim: "along", refract });
        }
      }
    }

    const forwarded = forwardedRefLatest.current;
    if (typeof forwarded === "function") forwarded(node);
    else if (forwarded) forwarded.current = node;
  }, [kind]);
}

function hasDialogSurface(includeClosed: boolean): boolean {
  for (const [node, kind] of surfaces) {
    if (kind === "dialog" && node.isConnected && (includeClosed || node.dataset.state !== "closed")) return true;
  }
  return false;
}

export function hasAnyDialogMounted(): boolean {
  return hasDialogSurface(true);
}

export function hasOpenDialogSurface(): boolean {
  return hasDialogSurface(false);
}

export function hasAnyOverlayMounted(): boolean {
  const active = typeof document !== "undefined" ? document.activeElement : null;
  for (const [node, kind] of surfaces) {
    if (!node.isConnected) continue;
    if (kind === "popup" && !(active instanceof Node && node.contains(active))) continue;
    return true;
  }
  return false;
}
