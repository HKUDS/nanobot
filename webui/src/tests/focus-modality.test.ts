import { afterEach, describe, expect, it } from "vitest";

import { hasTouchFocusIntent, installFocusModality } from "@/lib/focus-modality";
import { findCssFocusModalityViolations } from "../../scripts/check-focus-modality.mjs";
import { compiledGlobalCss } from "./compiled-global-css";

describe("focus modality", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    document.body.innerHTML = "";
  });

  function setupModality() {
    const cleanup = installFocusModality(document);
    cleanups.push(cleanup);
    return cleanup;
  }

  it("keeps pointer modality across Shift+click, modifier keys, Escape, and shortcuts", () => {
    setupModality();
    const button = document.createElement("button");
    button.textContent = "View diff";
    document.body.append(button);

    expect(document.documentElement.dataset.focusModality).toBe("pointer");

    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, bubbles: true }));
    button.dispatchEvent(new MouseEvent("mousedown", { shiftKey: true, bubbles: true }));
    button.focus();
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, repeat: true, bubbles: true }));
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true }));
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", altKey: true, bubbles: true }));

    expect(document.documentElement.dataset.focusModality).toBe("pointer");
  });

  it("enters keyboard modality on keyboard navigation and keeps it across Escape until pointer input", () => {
    setupModality();
    const button = document.createElement("button");
    document.body.append(button);
    button.focus();

    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("keyboard");

    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("keyboard");

    button.dispatchEvent(new MouseEvent("mousedown", { shiftKey: true, bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("pointer");

    button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("keyboard");

    button.dispatchEvent(new Event("touchstart", { bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("pointer");

    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("keyboard");
  });

  it("keeps touch intent through a compatibility mousedown until mouse or keyboard navigation", () => {
    setupModality();
    document.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch" }));
    document.dispatchEvent(new MouseEvent("mousedown"));
    expect(hasTouchFocusIntent(document)).toBe(true);

    document.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    expect(hasTouchFocusIntent(document)).toBe(false);
    document.dispatchEvent(new Event("touchstart"));
    expect(hasTouchFocusIntent(document)).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    expect(hasTouchFocusIntent(document)).toBe(false);
  });

  it("distinguishes text-entry editing from keyboard focus navigation", () => {
    setupModality();
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    document.body.append(input, textarea);

    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("pointer");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("keyboard");

    textarea.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    textarea.focus();
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("pointer");

    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.documentElement.dataset.focusModality).toBe("keyboard");
  });

  it("gates Tailwind focus-visible variants, base outlines, and composite inputs on keyboard modality while preserving explicit accessibility modes", async () => {
    const css = await compiledGlobalCss(
      'class="focus-visible:ring-2 group-focus-visible:ring-2 peer-focus-visible:ring-2 has-focus-visible:ring-2 forced-colors:focus:[outline:auto]"',
    );
    const selectors: string[] = [];
    let hasBaseReset = false;
    let hasKeyboardBaseOutline = false;
    let hasExplicitA11yBaseOutline = false;
    let hasKeyboardCompositeInputRing = false;

    css.walkRules((rule) => {
      if (rule.selector.includes("focus-visible")) selectors.push(rule.selector);
      if (rule.selector === ":focus-visible") {
        const isA11yMedia = rule.parent?.type === "atrule"
          && rule.parent.name === "media"
          && rule.parent.params.includes("prefers-contrast: more")
          && rule.parent.params.includes("forced-colors: active");
        if (isA11yMedia) {
          hasExplicitA11yBaseOutline = rule.nodes.some((node) => node.type === "decl" && node.prop === "outline" && node.value.includes("Highlight"));
        } else if (rule.nodes.some((node) => node.type === "decl" && node.prop === "outline" && node.value === "none")) {
          hasBaseReset = true;
        }
      }
      if (rule.selector === ':where(:root:not([data-focus-modality="pointer"])) :focus-visible') {
        hasKeyboardBaseOutline = rule.nodes.some((node) => node.type === "decl" && node.prop === "outline" && node.value.includes("solid"));
      }
      if (
        rule.selector.includes(':where(:root:not([data-focus-modality="pointer"]))')
        && rule.selector.includes("input.touch-text-input:not(.glass-field, .appearance-size-input):focus-visible")
      ) {
        hasKeyboardCompositeInputRing = rule.nodes.some((node) => node.type === "decl" && node.prop === "box-shadow");
      }
    });

    expect(selectors.some((selector) =>
      selector === ':where(:root:not([data-focus-modality="pointer"])) .focus-visible\\:ring-2:focus-visible',
    )).toBe(true);
    expect(selectors.some((selector) =>
      selector.includes(':where(:root:not([data-focus-modality="pointer"])) .group:focus-visible .group-focus-visible\\:ring-2'),
    )).toBe(true);
    expect(selectors.some((selector) =>
      selector.includes(':where(:root:not([data-focus-modality="pointer"])) .peer:focus-visible ~ .peer-focus-visible\\:ring-2'),
    )).toBe(true);
    expect(selectors.some((selector) =>
      selector.includes(':where(:root:not([data-focus-modality="pointer"])) .has-focus-visible\\:ring-2:has(:focus-visible)'),
    )).toBe(true);
    expect(hasBaseReset).toBe(true);
    expect(hasKeyboardBaseOutline).toBe(true);
    expect(hasExplicitA11yBaseOutline).toBe(true);
    expect(hasKeyboardCompositeInputRing).toBe(true);
    expect(findCssFocusModalityViolations(css.toString(), "globals.css")).toEqual([]);
  });
});
