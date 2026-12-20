import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

import { findLocaleCopyViolations } from "./check-locale-copy.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const eslint = new ESLint({
  cwd: repoRoot,
  overrideConfigFile: "webui/eslint.config.js",
});

async function lintCopyPunctuationErrors(code, filePath) {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages
    .filter((message) => (
      message.ruleId === "no-restricted-syntax"
      && (message.message.includes("em-dash") || message.message.includes("middle-dot"))
    ))
    .map((message) => ({ line: message.line, message: message.message }));
}

test("rejects em-dash and middle-dot separators in UI strings, template literals, and JSX text", async () => {
  for (const filePath of [
    "webui/src/components/ExampleCopy.tsx",
    "nanobot/channels/example/webui/ExampleCopy.tsx",
  ]) {
    const errors = await lintCopyPunctuationErrors(`
      export function ExampleCopy({ prefix, title }: { prefix: string; title: string }) {
        const empty = "—";
        const combined = \`\${prefix} — \${title}\`;
        const joined = [prefix, title].join(" · ");
        const dotted = \`\${prefix} · \${title}\`;
        return <p>{empty}{combined}{joined}{dotted}Connection interrupted — retry · later.</p>;
      }
    `, filePath);

    expect(errors.map((entry) => entry.line)).toEqual([3, 4, 5, 6, 7, 7]);
  }
});

test("allows standard punctuation, layout spacing, regex matchers, Korean interpuncts, and comments", async () => {
  const errors = await lintCopyPunctuationErrors(`
    // Parsing external markdown headings — comments · are allowed.
    const EXTERNAL_HEADING = /^(.*?)\\s*(?:[—–·]| - |:)\\s*(.+)$/;
    export function ExampleValid({ prefix, title }: { prefix: string; title: string }) {
      const empty = "-";
      const combined = \`\${prefix}: \${title}\`;
      const korean = "VPN·프록시";
      return <p>{EXTERNAL_HEADING.test(title) ? combined : empty}{korean}</p>;
    }
  `, "webui/src/components/ExampleValid.tsx");

  expect(errors).toEqual([]);
});

test("rejects em-dash and middle-dot separators in every locale translation file", () => {
  expect(findLocaleCopyViolations(repoRoot)).toEqual([]);
});
