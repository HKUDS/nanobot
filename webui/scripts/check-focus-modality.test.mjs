import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  findCssFocusModalityViolations,
  findRepoFocusModalityViolations,
  isSelectorGatedOnKeyboardModality,
} from "./check-focus-modality.mjs";

test("rejects ungated focus rings and modality bypass selectors in CSS", () => {
  const css = `
    .session-search-input:focus-within {
      box-shadow: inset 0 0 0 2px hsl(var(--ring) / 0.75);
    }
    .glass-field:focus-visible {
      @apply ring-1 ring-inset;
    }
    .appearance-custom-option:has(input:focus-visible) {
      outline: 2px solid hsl(var(--ring) / 0.65);
    }
    .bypass:focus-visible:where(:root:not([data-focus-modality="pointer"]) *, textarea, input) {
      box-shadow: inset 0 0 0 2px black;
    }
    :not(:root:not([data-focus-modality="pointer"])) .negated:focus-visible {
      outline: 2px solid black;
    }
    .focus\\:outline:focus {
      outline-style: solid;
    }
    .focus\\:outline-2:focus {
      outline-width: 2px;
    }
    @media (hover: hover), (forced-colors: active) {
      .partial-a11y:focus-visible {
        outline: 2px solid Highlight;
      }
    }
    input:not([type="checkbox"]):focus-visible {
      outline: 2px solid black;
    }
    textarea + button:focus-visible {
      outline: 2px solid black;
    }
    :where(textarea) button:focus-visible {
      outline: 2px solid black;
    }
    div:has(textarea):focus-visible {
      outline: 2px solid black;
    }
    [contenteditable="false"]:focus-visible {
      outline: 2px solid black;
    }
  `;

  const violations = findCssFocusModalityViolations(css, "example.css");
  expect(violations.map((entry) => entry.selector)).toEqual([
    ".session-search-input:focus-within",
    ".glass-field:focus-visible",
    ".appearance-custom-option:has(input:focus-visible)",
    '.bypass:focus-visible:where(:root:not([data-focus-modality="pointer"]) *, textarea, input)',
    ':not(:root:not([data-focus-modality="pointer"])) .negated:focus-visible',
    ".focus\\:outline:focus",
    ".focus\\:outline-2:focus",
    ".partial-a11y:focus-visible",
    'input:not([type="checkbox"]):focus-visible',
    "textarea + button:focus-visible",
    ":where(textarea) button:focus-visible",
    "div:has(textarea):focus-visible",
    '[contenteditable="false"]:focus-visible',
  ]);
});

test("allows keyboard-gated focus rings, strict text-entry focus rings, minified selectors, outline resets, and explicit accessibility modes", () => {
  const css = `
    :focus-visible {
      outline: none;
    }
    .focus\\:outline-none:focus {
      outline: 2px solid transparent;
      outline-offset: 2px;
    }
    .focus\\:\\[outline\\:0\\]:focus {
      outline: 0;
    }
    .focus\\:ring-0:focus {
      --tw-ring-offset-shadow: var(--tw-ring-inset) 0 0 0 var(--tw-ring-offset-width) var(--tw-ring-offset-color);
      --tw-ring-shadow: var(--tw-ring-inset) 0 0 0 calc(0px + var(--tw-ring-offset-width)) var(--tw-ring-color);
      box-shadow: var(--tw-ring-offset-shadow), var(--tw-ring-shadow), var(--tw-shadow, 0 0 #0000);
    }
    .glass-field:focus-visible {
      outline: none;
      background-color: var(--control-active-fill);
      --tw-ring-color: hsl(var(--ring) / 0.65);
    }
    :where(:root:not([data-focus-modality="pointer"])) .glass-field:focus-visible {
      @apply ring-1 ring-inset;
    }
    .glass-field:focus-visible:where(:root:not([data-focus-modality=pointer]) *,textarea,[contenteditable]:not([contenteditable=false]),input:not([type=button],[type=submit],[type=reset],[type=checkbox],[type=radio],[type=range],[type=file],[type=color],[type=image])) {
      @apply ring-2 ring-inset;
    }
    :where(textarea, [contenteditable]:not([contenteditable="false"]), input:not([type="button"], [type="submit"], [type="reset"], [type="checkbox"], [type="radio"], [type="range"], [type="file"], [type="color"], [type="image"])):focus-visible {
      outline: 2px solid hsl(var(--ring) / 0.85);
    }
    input[type="text"]:focus-visible {
      outline: 2px solid hsl(var(--ring));
    }
    :where(div:focus-within):not(.session-search-input):has(> input.touch-text-input:not([type="button"], [type="submit"], [type="reset"], [type="checkbox"], [type="radio"], [type="range"], [type="file"], [type="color"], [type="image"], .glass-field, .appearance-size-input):focus-visible) {
      box-shadow: inset 0 0 0 2px hsl(var(--ring) / 0.75);
    }
    :is(.dark .dark\\:focus-visible\\:ring-2:focus-visible:where(:root:not([data-focus-modality=pointer]) *,textarea,[contenteditable]:not([contenteditable=false]),input:not([type=button]):not([type=submit]):not([type=reset]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=color]):not([type=image]))) {
      box-shadow: inset 0 0 0 2px black;
    }
    :where(:root:not([data-focus-modality=pointer])) .focus-visible\\:ring-2:focus-visible {
      box-shadow: var(--tw-ring-offset-shadow), var(--tw-ring-shadow), var(--tw-shadow, 0 0 #0000);
    }
    html[data-focus-modality=keyboard] .custom:focus-visible {
      outline: 2px solid hsl(var(--ring));
    }
    @media (prefers-contrast: more), (forced-colors: active) {
      :focus-visible {
        outline: 2px solid Highlight;
      }
      .session-search-input:focus-within {
        outline: 2px solid Highlight;
      }
    }
    .row:focus-within {
      background-color: hsl(var(--muted) / 0.5);
      opacity: 1;
    }
  `;

  expect(findCssFocusModalityViolations(css, "valid.css")).toEqual([]);
  expect(isSelectorGatedOnKeyboardModality(':where(:root:not([data-focus-modality="pointer"])) .a:focus-visible')).toBe(true);
  expect(isSelectorGatedOnKeyboardModality(':where(:root:not([data-focus-modality=pointer])) .a:focus-visible')).toBe(true);
  expect(isSelectorGatedOnKeyboardModality('.a:focus-visible:where(:root:not([data-focus-modality=pointer]) *, input)')).toBe(false);
});

test("repository WebUI stylesheets contain no ungated pointer focus rings", () => {
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  expect(findRepoFocusModalityViolations(repoRoot)).toEqual([]);
});
