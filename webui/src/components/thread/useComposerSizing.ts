import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TFunction } from "i18next";

import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { onFontsReady } from "@/lib/fonts-ready";
import { isShellViewTransitionActive, onShellViewTransitionSettled } from "@/components/thread/session-transition";

const COMPACT_CONTROLS_WIDTH_PX = 512;
const NARROW_USAGE_META_WIDTH_PX = 360;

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
  const [compactControls, setCompactControls] = useState(false);
  const [narrowUsageControls, setNarrowUsageControls] = useState(false);
  const nativeDraftSizing = globalThis.CSS?.supports?.("field-sizing", "content") ?? false;

  const measureDraft = useCallback(() => {
    const input = textareaRef.current;
    if (!input) return;
    if (!nativeDraftSizing) autosizeTextarea(input);
    if (expandable) setDraftOverflows(input.scrollHeight > input.clientHeight);
    if (mentionOverlayRef.current) mentionOverlayRef.current.scrollTop = input.scrollTop;
  }, [expandable, nativeDraftSizing]);

  useLayoutEffect(() => {
    const form = formRef.current;
    const input = textareaRef.current;
    if (!form || !input) return;
    let previousWidth = 0;
    let cancelDeferred: (() => void) | undefined;
    const update = () => {
      cancelDeferred = undefined;
      const width = form.clientWidth || form.getBoundingClientRect().width;
      if (width <= 0) return;
      if (width !== previousWidth) {
        previousWidth = width;
        setCompactControls(width <= COMPACT_CONTROLS_WIDTH_PX);
        setNarrowUsageControls(width <= NARROW_USAGE_META_WIDTH_PX);
        measureDraft();
      } else if (expandable) {
        setDraftOverflows(input.scrollHeight > input.clientHeight);
      }
    };
    const handleResize = () => {
      if (isShellViewTransitionActive()) {
        cancelDeferred?.();
        cancelDeferred = onShellViewTransitionSettled(update);
        return;
      }
      update();
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(handleResize);
    observer?.observe(form);
    if (expandable) observer?.observe(input);
    window.addEventListener("resize", update);
    return () => {
      cancelDeferred?.();
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [expandable, measureDraft]);

  const resolvedPlaceholder = placeholder ?? t("thread.composer.placeholder");
  const showCompactPlaceholder = placeholder === undefined && compactPlaceholder;
  const displayedPlaceholder = showCompactPlaceholder ? t("thread.composer.placeholderCompact") : resolvedPlaceholder;

  useLayoutEffect(() => {
    const input = textareaRef.current;
    const text = placeholderMeasureRef.current;
    if (!input || !text || placeholder !== undefined) return;
    let cancelDeferred: (() => void) | undefined;
    const measure = () => {
      cancelDeferred = undefined;
      const style = getComputedStyle(input);
      const available = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      if (available > 0) setCompactPlaceholder(text.getBoundingClientRect().width > available);
    };
    const handleResize = () => {
      if (isShellViewTransitionActive()) {
        cancelDeferred?.();
        cancelDeferred = onShellViewTransitionSettled(measure);
        return;
      }
      measure();
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(handleResize);
    observer?.observe(input);
    observer?.observe(text);
    window.addEventListener("resize", measure);
    const stopFonts = onFontsReady(measure);
    return () => {
      cancelDeferred?.();
      stopFonts();
      observer?.disconnect();
      window.removeEventListener("resize", measure);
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

  return {
    formRef, mentionOverlayRef, compactControls, narrowUsageControls,
    placeholderMeasureRef, resolvedPlaceholder, displayedPlaceholder, nativeDraftSizing,
    resize: { draftExpanded, draftOverflows, draftResizeLabel, toggleDraftSize },
    measurement: { measureDraft, compactControls, draftExpanded, setDraftExpanded, readingTextSize, customReadingTextSize },
  };
}

export function useComposerDraftMeasurement(
  measurement: ReturnType<typeof useComposerSizing>["measurement"],
  mentionInput: { value: string; isComposing: boolean },
) {
  const { measureDraft, compactControls, draftExpanded, setDraftExpanded, readingTextSize, customReadingTextSize } = measurement;
  useLayoutEffect(() => {
    if (mentionInput.isComposing) return;
    if (!mentionInput.value) setDraftExpanded(false);
    measureDraft();
  }, [compactControls, draftExpanded, measureDraft, mentionInput.isComposing, mentionInput.value]);

  useEffect(() => {
    measureDraft();
  }, [readingTextSize, customReadingTextSize, measureDraft]);
}
