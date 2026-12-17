import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  const detachedFocus = useRef<HTMLElement | null>(null);
  const setInlineHost = useCallback((host: HTMLDivElement | null) => {
    // Capture focus before React removes the loading viewport's inline host.
    if (!host) {
      const active = document.activeElement;
      detachedFocus.current = active instanceof HTMLElement && composerMount.contains(active) ? active : null;
    }
    setLocalComposerHost(host);
  }, [composerMount]);
  const inlineComposer = composerPortalTarget === undefined || (!multiplePanes && sidebarOpen && composerActive);
  const composerDestination = inlineComposer ? localComposerHost : composerPortalTarget;
  useLayoutEffect(() => {
    // The inline host ref arrives on the next render. Keep the focused input
    // attached until that destination is ready.
    const previousFocus = detachedFocus.current;
    detachedFocus.current = null;
    if (!composerDestination) { if (!inlineComposer) composerMount.remove(); return; }
    if (composerMount.parentElement === composerDestination) return;
    // Move the host, not the React subtree, to preserve the input and its draft.
    const active = document.activeElement === document.body ? previousFocus : document.activeElement;
    const focused = active instanceof HTMLElement && composerMount.contains(active) ? active : null;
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
    const inset = Math.max(0, contextSidebarHost.getBoundingClientRect().bottom - composerSurface.getBoundingClientRect().bottom);
    const nextValue = `${inset}px`;
    if (contextSidebarHost.style.getPropertyValue("--sidebar-bottom-inset") !== nextValue) {
      contextSidebarHost.style.setProperty("--sidebar-bottom-inset", nextValue);
    }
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
    () => (inlineComposer ? <div ref={setInlineHost} /> : null),
    [inlineComposer, setInlineHost],
  );
  return { composerMount, inlineComposerHost, setComposerSurface, alignSidebar };
}

let cachedRootRemPx: number | null = null;
let rootRemUsers = 0;
let stopObservingRootRem: (() => void) | null = null;
const rootRemListeners = new Set<() => void>();

function readRootRemPx(): number {
  if (cachedRootRemPx === null) {
    cachedRootRemPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  }
  return cachedRootRemPx;
}

function subscribeRootRemPx(onChange: () => void): () => void {
  if (rootRemUsers++ === 0 && typeof MutationObserver !== "undefined") {
    const observer = new MutationObserver(() => {
      cachedRootRemPx = null;
      for (const listener of rootRemListeners) listener();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class", "data-reading-text-size"],
    });
    stopObservingRootRem = () => {
      observer.disconnect();
      cachedRootRemPx = null;
    };
  }
  rootRemListeners.add(onChange);
  return () => {
    rootRemListeners.delete(onChange);
    if (--rootRemUsers === 0) {
      stopObservingRootRem?.();
      stopObservingRootRem = null;
      cachedRootRemPx = null;
    }
  };
}

export function usePromptNavigatorTrigger(conversationElement: HTMLElement | null) {
  const touchPromptSearch = useMediaQuery("(any-pointer: coarse)");
  const [narrowPromptRail, setNarrowPromptRail] = useState(false);
  useLayoutEffect(() => {
    if (touchPromptSearch || !conversationElement) {
      setNarrowPromptRail(false);
      return;
    }
    let lastWidth = 0;
    const measure = (width: number) => {
      if (width <= 0) return;
      lastWidth = width;
      const next = width <= 59 * readRootRemPx();
      setNarrowPromptRail((previous) => (previous === next ? previous : next));
    };
    const unsubscribeRem = subscribeRootRemPx(() => {
      if (lastWidth > 0) measure(lastWidth);
    });
    if (typeof ResizeObserver === "undefined") {
      measure(conversationElement.getBoundingClientRect().width);
      return unsubscribeRem;
    }
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width));
    observer.observe(conversationElement);
    return () => {
      observer.disconnect();
      unsubscribeRem();
    };
  }, [conversationElement, touchPromptSearch]);
  return touchPromptSearch || narrowPromptRail;
}
