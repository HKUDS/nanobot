import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist", "coverage", "node_modules", "*.config.js"],
    linterOptions: {
      reportUnusedDisableDirectives: "off",
    },
  },
  js.configs.recommended,
  {
    files: ["webui/src/**/*.{ts,tsx}", "nanobot/channels/*/webui/**/*.{ts,tsx}"],
    ignores: ["webui/src/tests/**"],
    rules: {
      "no-restricted-syntax": ["error", {
        selector: "CallExpression[callee.property.name=/^(matches|closest|querySelector|querySelectorAll)$/] > :matches(Literal[value=/:focus-visible/], TemplateLiteral:has(TemplateElement[value.raw=/:focus-visible/]))",
        message: "Native :focus-visible is not navigation intent. Use the shared focus-visible variant for styles or hasKeyboardFocusIntent for custom painting.",
      }],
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
