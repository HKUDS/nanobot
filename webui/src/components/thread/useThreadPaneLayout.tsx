import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";

interface ThreadPaneLayout {
  composerPortalTarget?: HTMLElement | null;
  composerActive: boolean;
  multiplePanes: boolean;
  sidebarOpen: boolean;
  contextSidebarHost: HTMLElement | null;
}

export function useThreadPaneLayout({
  composerPortalTarget, composerActive, multiplePanes, sidebarOpen, contextSidebarHost,
}: ThreadPaneLayout) {
  const [localComposerHost, setLocalComposerHost] = useState<HTMLDivElement | null>(null);
  const [composerMount] = useState(() => document.createElement("div"));
  const inlineComposer = composerPortalTarget === undefined || (!multiplePanes && sidebarOpen && composerActive);
  const composerDestination = inlineComposer ? localComposerHost : composerPortalTarget;
  useLayoutEffect(() => {
    // The inline host ref arrives on the next render. Keep the focused input
    // attached until that destination is ready.
    if (!composerDestination) { if (!inlineComposer) composerMount.remove(); return; }
    if (composerMount.parentElement === composerDestination) return;
    // Move the host, not the React subtree, to preserve the input and its draft.
    const focused = document.activeElement instanceof HTMLElement && composerMount.contains(document.activeElement)
      ? document.activeElement : null;
    const selection = document.getSelection();
    const range = focused && selection?.rangeCount && composerMount.contains(selection.getRangeAt(0).commonAncestorContainer)
      ? selection.getRangeAt(0).cloneRange() : null;
    composerDestination.appendChild(composerMount);
    focused?.focus({ preventScroll: true });
    if (range && selection) { selection.removeAllRanges(); selection.addRange(range); }
  }, [composerDestination, composerMount, inlineComposer]);
  useLayoutEffect(() => () => composerMount.remove(), [composerMount]);

  const [composerSurface, setComposerSurface] = useState<HTMLDivElement | null>(null);
  const alignSidebar = useCallback(() => {
    if (!sidebarOpen || !inlineComposer || !contextSidebarHost || !composerSurface) return;
    // Metadata can wrap below the input card. The viewport also reports grid
    // movement, which changes the surface's position without resizing it.
    const inset = contextSidebarHost.getBoundingClientRect().bottom - composerSurface.getBoundingClientRect().bottom;
    contextSidebarHost.style.setProperty("--sidebar-bottom-inset", `${Math.max(0, inset)}px`);
  }, [contextSidebarHost, composerSurface, sidebarOpen, inlineComposer]);
  useLayoutEffect(() => {
    if (!sidebarOpen || !inlineComposer || !contextSidebarHost || !composerSurface) return;
    alignSidebar();
    const observer = new ResizeObserver(alignSidebar);
    observer.observe(contextSidebarHost);
    observer.observe(composerMount);
    observer.observe(composerSurface);
    return () => observer.disconnect();
  }, [alignSidebar, contextSidebarHost, sidebarOpen, inlineComposer, composerDestination, composerMount, composerSurface]);
  const inlineComposerHost = useMemo(
    () => (inlineComposer ? <div ref={setLocalComposerHost} /> : null),
    [inlineComposer],
  );
  return { composerMount, inlineComposerHost, setComposerSurface, alignSidebar };
}

export function usePromptNavigatorTrigger(conversationElement: HTMLElement | null) {
  const touchPromptSearch = useMediaQuery("(any-pointer: coarse)");
  const [narrowPromptRail, setNarrowPromptRail] = useState(false);
  useLayoutEffect(() => {
    if (!conversationElement) {
      setNarrowPromptRail(false);
      return;
    }
    const measure = (width: number) => {
      if (width <= 0) return;
      const remPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      setNarrowPromptRail(width <= 59 * remPx);
    };
    measure(conversationElement.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width));
    observer.observe(conversationElement);
    return () => observer.disconnect();
  }, [conversationElement]);
  return touchPromptSearch || narrowPromptRail;
}
