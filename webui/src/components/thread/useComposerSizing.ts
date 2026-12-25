import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TFunction } from "i18next";

import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { onFontsReady } from "@/lib/fonts-ready";

const COMPACT_CONTROLS_WIDTH_PX = 512;
const NARROW_USAGE_META_WIDTH_PX = 360;

// A viewport resize can reposition the control even if its measured elements did not resize.
export function watchComposerSize(measure: () => void, ...targets: (Element | null | undefined)[]) {
  measure();
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
  for (const target of targets) if (target) observer?.observe(target);
  window.addEventListener("resize", measure);
  return () => {
    observer?.disconnect();
    window.removeEventListener("resize", measure);
  };
}

export function onNextFrame(callback: () => void) {
  const id = requestAnimationFrame(callback);
  return () => cancelAnimationFrame(id);
}

function autosizeTextarea(input: HTMLTextAreaElement) {
  const container = input.parentElement!;
  const previousMinHeight = container.style.minHeight;
  const scrollTop = input.scrollTop;
  // Even a temporary one-row measurement can expand the transcript and clamp its scrollTop.
  container.style.minHeight = `${container.getBoundingClientRect().height}px`;
  try {
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
    input.scrollTop = scrollTop;
  } finally {
    container.style.minHeight = previousMinHeight;
  }
}

export function useComposerSizing(
  textareaRef: RefObject<HTMLTextAreaElement>,
  expandable: boolean,
  placeholder: string | undefined,
  t: TFunction,
) {
  const [compactPlaceholder, setCompactPlaceholder] = useState(false);
  const [draftExpanded, setDraftExpanded] = useState(false);
  const [draftOverflows, setDraftOverflows] = useState(false);
  const { readingTextSize, customReadingTextSize } = useLocalPreferences();
  const placeholderMeasureRef = useRef<HTMLSpanElement>(null);
  const mentionOverlayRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [layout, setLayout] = useState<"wide" | "compact" | "narrow">("wide");
  const compactControls = layout !== "wide";
  const nativeDraftSizing = globalThis.CSS?.supports?.("field-sizing", "content") ?? false;

  const measureDraft = useCallback((resize = true) => {
    const input = textareaRef.current;
    if (!input) return;
    if (resize && !nativeDraftSizing) autosizeTextarea(input);
    if (expandable) setDraftOverflows(input.scrollHeight > input.clientHeight);
    if (resize && mentionOverlayRef.current) mentionOverlayRef.current.scrollTop = input.scrollTop;
  }, [expandable, nativeDraftSizing]);

  useLayoutEffect(() => {
    const form = formRef.current;
    const input = textareaRef.current;
    if (!form || !input) return;
    let previousWidth = 0;
    const update = () => {
      const width = form.clientWidth || form.getBoundingClientRect().width;
      if (width <= 0) return;
      if (width === previousWidth) return measureDraft(false);
      previousWidth = width;
      setLayout(width <= NARROW_USAGE_META_WIDTH_PX ? "narrow" : width <= COMPACT_CONTROLS_WIDTH_PX ? "compact" : "wide");
      measureDraft();
    };
    return watchComposerSize(update, form, expandable ? input : null);
  }, [expandable, measureDraft]);

  const resolvedPlaceholder = placeholder ?? t("thread.composer.placeholder");
  const showCompactPlaceholder = placeholder === undefined && compactPlaceholder;
  const displayedPlaceholder = showCompactPlaceholder ? t("thread.composer.placeholderCompact") : resolvedPlaceholder;

  useLayoutEffect(() => {
    const input = textareaRef.current;
    const text = placeholderMeasureRef.current;
    if (!input || !text || placeholder !== undefined) return;
    const measure = () => {
      const style = getComputedStyle(input);
      const available = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      if (available > 0) setCompactPlaceholder(text.getBoundingClientRect().width > available);
    };
    const stop = watchComposerSize(measure, input, text);
    const stopFonts = onFontsReady(measure);
    return () => {
      stopFonts();
      stop();
    };
  }, [placeholder, resolvedPlaceholder, compactControls, readingTextSize, customReadingTextSize]);

  const draftResizeLabel = t(draftExpanded ? "thread.composer.collapseDraft" : "thread.composer.expandDraft");
  const toggleDraftSize = () => {
    const input = textareaRef.current;
    if (!input) return;
    const followCaret = draftExpanded && input.selectionStart === input.value.length
      && input.scrollHeight - input.clientHeight - input.scrollTop <= 1;
    setDraftExpanded(!draftExpanded);
    input.focus({ preventScroll: true });
    if (followCaret) requestAnimationFrame(() => { input.scrollTop = input.scrollHeight; });
  };

  const syncDraft = useCallback((value: string, composing: boolean) => {
    if (composing) return;
    if (!value) setDraftExpanded(false);
    const shortLine = value.length > 0 && value.length < 64 && !value.includes("\n");
    if (nativeDraftSizing && !mentionOverlayRef.current && !draftOverflows && shortLine) return;
    measureDraft();
  }, [compactControls, draftExpanded, draftOverflows, measureDraft, nativeDraftSizing]);
  useEffect(measureDraft, [readingTextSize, customReadingTextSize, measureDraft]);

  return {
    formRef, mentionOverlayRef, compactControls, narrowUsageControls: layout === "narrow",
    placeholderMeasureRef, resolvedPlaceholder, displayedPlaceholder, nativeDraftSizing,
    draftExpanded, draftOverflows, draftResizeLabel, toggleDraftSize, syncDraft,
  };
}
