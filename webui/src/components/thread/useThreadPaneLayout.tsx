import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as PanelKeyEvent } from "react";
import { hasAnyOverlayMounted } from "@/lib/dom-overlays";
import { isInlineComposer } from "@/application/pane/view";
import { useMediaQuery } from "@/hooks/useMediaQuery";

export function usePanelEscape(active: boolean, close: () => void) {
  const onKeyDown = useCallback((event: KeyboardEvent | PanelKeyEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || ("isComposing" in event && event.isComposing)) return;
    if (hasAnyOverlayMounted()) return;
    event.preventDefault();
    close();
  }, [close]);
  useEffect(() => {
    if (!active) return;
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, onKeyDown]);
  return onKeyDown;
}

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
    if (!host) {
      const active = document.activeElement;
      detachedFocus.current = active instanceof HTMLElement && composerMount.contains(active) ? active : null;
    }
    setLocalComposerHost(host);
  }, [composerMount]);
  const inlineComposer = isInlineComposer(composerPortalTarget !== undefined, multiplePanes, composerActive, sidebarOpen);
  const composerDestination = inlineComposer ? localComposerHost : composerPortalTarget;
  useLayoutEffect(() => {
    const previousFocus = detachedFocus.current;
    detachedFocus.current = null;
    if (!composerDestination) { if (!inlineComposer) composerMount.remove(); return; }
    if (composerMount.parentElement === composerDestination) return;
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
let rootObserver: MutationObserver | undefined;
const rootRemListeners = new Set<() => void>();

function subscribeRootRemPx(onChange: () => void): () => void {
  if (!rootObserver && typeof MutationObserver !== "undefined") {
    rootObserver = new MutationObserver(() => {
      cachedRootRemPx = null;
      for (const listener of rootRemListeners) listener();
    });
    rootObserver.observe(document.documentElement, {
      attributes: true, attributeFilter: ["style", "class", "data-reading-text-size"],
    });
  }
  rootRemListeners.add(onChange);
  return () => {
    rootRemListeners.delete(onChange);
    if (!rootRemListeners.size) {
      rootObserver?.disconnect();
      rootObserver = undefined;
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
      cachedRootRemPx ??= Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      setNarrowPromptRail(width <= 59 * cachedRootRemPx);
    };
    const unsubscribeRem = subscribeRootRemPx(() => measure(lastWidth));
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
