import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

import { findLocaleEmDashViolations } from "./check-locale-copy.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const eslint = new ESLint({
  cwd: repoRoot,
  overrideConfigFile: "webui/eslint.config.js",
});

async function lintEmDashErrors(code, filePath) {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages
    .filter((message) => message.ruleId === "no-restricted-syntax" && message.message.includes("em-dash"))
    .map((message) => ({ line: message.line, message: message.message }));
}

test("rejects em-dash characters in UI string literals, template literals, and JSX text", async () => {
  for (const filePath of [
    "webui/src/components/ExampleCopy.tsx",
    "nanobot/channels/example/webui/ExampleCopy.tsx",
  ]) {
    const errors = await lintEmDashErrors(`
      export function ExampleCopy({ prefix, title }: { prefix: string; title: string }) {
        const empty = "—";
        const combined = \`\${prefix} — \${title}\`;
        return <p>{empty}{combined}Connection interrupted — retry later.</p>;
      }
    `, filePath);

    expect(errors.map((entry) => entry.line)).toEqual([3, 4, 5]);
  }
});

test("allows standard punctuation, regex matchers, and code comments", async () => {
  const errors = await lintEmDashErrors(`
    // Parsing external markdown headings — comments are allowed.
    const EXTERNAL_HEADING = /^(.*?)\\s*(?:[—–]| - |:)\\s*(.+)$/;
    export function ExampleValid({ prefix, title }: { prefix: string; title: string }) {
      const empty = "-";
      const combined = \`\${prefix} - \${title}\`;
      return <p>{EXTERNAL_HEADING.test(title) ? combined : empty}</p>;
    }
  `, "webui/src/components/ExampleValid.tsx");

  expect(errors).toEqual([]);
});

test("rejects em-dash characters in every locale translation file", () => {
  expect(findLocaleEmDashViolations(repoRoot)).toEqual([]);
});
