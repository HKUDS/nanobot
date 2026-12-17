import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { TFunction } from "i18next";

import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import type { WorkspaceScopePayload } from "@/lib/types";

const COMPACT_CONTROLS_WIDTH_PX = 512;
const NARROW_USAGE_META_WIDTH_PX = 360;

function autosizeTextarea(input: HTMLTextAreaElement) {
  const container = input.parentElement!;
  const previousMinHeight = container.style.minHeight;
  const scrollTop = input.scrollTop;
  // Measuring the one-row textarea must not expand the sibling transcript and
  // clamp its native scroll offset, even temporarily before paint.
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
    const update = () => {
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
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(form);
    if (expandable) observer?.observe(input);
    window.addEventListener("resize", update);
    return () => {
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
    const measure = () => {
      const style = getComputedStyle(input);
      const available = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      if (available > 0) setCompactPlaceholder(text.getBoundingClientRect().width > available);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(input);
    observer?.observe(text);
    window.addEventListener("resize", measure);
    let active = true;
    void document.fonts?.ready.then(() => { if (active) measure(); });
    return () => {
      active = false;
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

// Run after the mention input and palette have committed their layout effects.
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
    // The parent projects typography tokens in its layout effect; measure after it.
    measureDraft();
  }, [readingTextSize, customReadingTextSize, measureDraft]);
}

export function useComposerToolbarWidth(
  formRef: RefObject<HTMLFormElement>,
  { compactControls, compactWhenIdle, modelLabel, isRecording, workspaceScope, targetPaneControl }: {
    compactControls: boolean;
    compactWhenIdle: boolean;
    modelLabel: string | null;
    isRecording: boolean;
    workspaceScope: WorkspaceScopePayload | null;
    targetPaneControl: ReactNode;
  },
) {
  useLayoutEffect(() => {
    if (!compactWhenIdle || compactControls) return;
    const form = formRef.current;
    const primary = form?.querySelector<HTMLElement>(".thread-composer-footer-primary");
    const actions = form?.querySelector<HTMLElement>(".thread-composer-footer-actions");
    if (!form || !primary || !actions) return;
    const controls = Array.from(primary.children).filter((child) => getComputedStyle(child).display !== "none");
    // Reserve the real toolbar width, including translated model labels, while
    // the footer slides beneath the input. Neither control is remounted.
    const measure = () => {
      const gap = parseFloat(getComputedStyle(primary).columnGap) || 0;
      const width = controls.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0)
        + Math.max(0, controls.length - 1) * gap + actions.getBoundingClientRect().width;
      form.style.setProperty("--composer-compact-controls-width", `${width}px`);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    controls.forEach((control) => observer?.observe(control));
    observer?.observe(actions);
    return () => observer?.disconnect();
  }, [compactControls, compactWhenIdle, modelLabel, isRecording, workspaceScope, targetPaneControl]);
}
