import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

const focusIntentRule = {
  selector: "CallExpression[callee.property.name=/^(matches|closest|querySelector|querySelectorAll)$/] > :matches(Literal[value=/:focus-visible/], TemplateLiteral:has(TemplateElement[value.raw=/:focus-visible/]))",
  message: "Native :focus-visible is not navigation intent. Use the shared focus-visible variant for styles or hasKeyboardFocusIntent for custom painting.",
};

const ungatedFocusRingPattern =
  "/(?:^|\\s)(?!(?:[a-z0-9-]+:)*(?:forced-colors|contrast-more):)(?:[a-z0-9-]+:)*(?:(?:group|peer)-)?(?:focus(?:-within)?|\\[[^\\]\\s]*:focus(?:-visible|-within)?[^\\]\\s]*\\]|has-\\[[^\\]\\s]*:focus(?:-visible|-within)?[^\\]\\s]*\\]):(?:ring(?:-(?!0\\b|none\\b)[\\w/[\\].-]+)?|outline(?!-none\\b|-0\\b|-offset\\b)(?:-[\\w/[\\].-]+)?|\\[(?:outline:(?!0\\b|none\\b)|box-shadow:(?!none\\b))[^\\]\\s]*\\])(?=\\s|$)/";

const pointerFocusRingRule = {
  selector: `:matches(Literal:not([regex])[value=${ungatedFocusRingPattern}], TemplateElement[value.raw=${ungatedFocusRingPattern}])`,
  message: "Do not paint focus rings with ungated focus/focus-within utilities. Use the modality-gated focus-visible, group-focus-visible, peer-focus-visible, or has-focus-visible variants (or explicit forced-colors:/contrast-more: accessibility variants).",
};

const emDashRule = {
  selector:
    ":matches(JSXText[value=/\\u2014/], Literal:not([regex])[value=/\\u2014/], TemplateElement[value.raw=/\\u2014/])",
  message:
    'Do not use em-dash ("—") in UI strings or copy. Use standard punctuation or "-" instead.',
};

const middleDotSeparatorRule = {
  selector:
    ":matches(JSXText[value=/(?:\\s\\u00b7|\\u00b7\\s|^\\s*\\u00b7\\s*$)/], Literal:not([regex])[value=/(?:\\s\\u00b7|\\u00b7\\s|^\\s*\\u00b7\\s*$)/], TemplateElement[value.raw=/(?:\\s\\u00b7|\\u00b7\\s|^\\s*\\u00b7\\s*$)/])",
  message:
    'Do not use middle-dot ("·") as a separator in UI strings or copy. Use layout spacing or standard punctuation instead.',
};

const feedbackBannerSurfacePattern = "/(?:^|\\s)(?:bg-(?!transparent\\b)[\\w/[\\].-]+|border(?:-(?!0\\b|none\\b|collapse\\b|separate\\b|spacing\\b)[\\w/[\\].-]+)?|fixed|absolute)(?=\\s|$)/";
const amberBorderPattern = "/(?:^|\\s|:)border-amber-[\\w/[\\].-]+/";
const amberBgPattern = "/(?:^|\\s|dark:)bg-amber-[\\w/[\\].-]+/";
const containerStylePattern = "/(?:^|\\s)(?:border(?=-|\\s|$)|p[xytrblse]?-\\d|fixed|absolute|sticky)(?=\\s|$)/";

const feedbackSurfaceRules = [
  {
    selector:
      `JSXOpeningElement:has(> JSXAttribute[name.name="role"]:has(Literal[value=/^(alert|status)$/])):has(> JSXAttribute[name.name="className"]:has(:matches(Literal[value=${feedbackBannerSurfacePattern}], TemplateElement[value.raw=${feedbackBannerSurfacePattern}])))`,
    message: 'Do not build custom alert/status banners or floating bars. Use useToast, useToastAttempt, or PersistentToast from "@/components/ui/toast"; keep single-field validation as an inline <p role="alert"> next to the input.',
  },
  {
    selector:
      `:matches(JSXOpeningElement[name.name=/^(div|section|aside|header|footer|article|p)$/]:has(> JSXAttribute[name.name="className"]:has(:matches(Literal[value=${amberBorderPattern}], TemplateElement[value.raw=${amberBorderPattern}]))), JSXOpeningElement[name.name=/^(div|section|aside|header|footer|article|p)$/]:has(> JSXAttribute[name.name="className"]:has(:matches(Literal[value=${amberBgPattern}], TemplateElement[value.raw=${amberBgPattern}]))):has(> JSXAttribute[name.name="className"]:has(:matches(Literal[value=${containerStylePattern}], TemplateElement[value.raw=${containerStylePattern}]))))`,
    message: 'Do not hand-roll amber warning banners outside src/components/ui/. Use useToast, useToastAttempt, or PersistentToast from "@/components/ui/toast"; keep single-field validation as an inline <p role="alert"> next to the input.',
  },
];

export default tseslint.config(
  {
    ignores: ["dist", "coverage", "node_modules", "*.config.js"],
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
  },
  js.configs.recommended,
  {
    files: ["webui/src/**/*.{ts,tsx}", "nanobot/channels/*/webui/**/*.{ts,tsx}"],
    ignores: ["webui/src/tests/**", "webui/src/dev/gallery/**"],
    rules: {
      "no-restricted-syntax": ["error", focusIntentRule, pointerFocusRingRule, emDashRule, middleDotSeparatorRule],
    },
  },
  {
    files: ["webui/src/dev/gallery/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": ["error", focusIntentRule, pointerFocusRingRule],
    },
  },
  {
    files: ["webui/src/**/*.{ts,tsx}", "nanobot/channels/*/webui/**/*.{ts,tsx}"],
    ignores: [
      "webui/src/tests/**",
      "webui/src/dev/gallery/**",
      "webui/src/components/ui/toast.tsx",
    ],
    rules: {
      "no-restricted-syntax": ["error", focusIntentRule, pointerFocusRingRule, emDashRule, middleDotSeparatorRule, ...feedbackSurfaceRules],
    },
  },
  ...tseslint.configs.recommended,
  {
    files: ["scripts/check_client_import_boundaries*.mjs", "webui/scripts/**/*.mjs"],
    languageOptions: {
      globals: { ...globals.node, Bun: "readonly" },
    },
  },
  {
    files: ["webui/vite.config.ts", "webui/vite.gallery.config.ts", "webui/playwright.config.ts"],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    files: [
      "webui/src/**/*.{ts,tsx}",
      "webui/browser/**/*.{ts,tsx}",
      "nanobot/channels/*/webui/**/*.{ts,tsx}",
      "nanobot/channels/*/tests/webui/**/*.{ts,tsx}",
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: {
        ...globals.browser,
        ...globals.es2020,
      },
    },
    plugins: {
      "react-hooks": reactHooks,
    },
    rules: {
      "react-hooks/rules-of-hooks": "error",
    },
  },
);
