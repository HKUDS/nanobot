import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

test("catches violations in command palette locales and gallery.html while ignoring chat Markdown locales", () => {
  const fixtureRoot = mkdtempSync(path.join(tmpdir(), "nanobot-locale-copy-"));
  try {
    const commandLocales = path.join(fixtureRoot, "nanobot", "command", "locales");
    const webuiDir = path.join(fixtureRoot, "webui");
    mkdirSync(commandLocales, { recursive: true });
    mkdirSync(webuiDir, { recursive: true });

    writeFileSync(
      path.join(commandLocales, "palette.json"),
      JSON.stringify({
        "palette.demo.title": { en: "Demo — item" },
        "palette.demo.description": { en: "First · Second" },
      }),
      "utf8",
    );
    writeFileSync(
      path.join(commandLocales, "core.json"),
      JSON.stringify({ "core.reply": { en: "Allowed chat reply — keep intact" } }),
      "utf8",
    );
    writeFileSync(
      path.join(commandLocales, "pairing.json"),
      JSON.stringify({ "pairing.reply": { en: "Pairing code — keep intact" } }),
      "utf8",
    );
    writeFileSync(
      path.join(webuiDir, "index.html"),
      "<!doctype html><title>Nanobot</title>\n",
      "utf8",
    );
    writeFileSync(
      path.join(webuiDir, "gallery.html"),
      "<!doctype html>\n<title>Nanobot — gallery · preview</title>\n",
      "utf8",
    );

    expect(findLocaleCopyViolations(fixtureRoot)).toEqual([
      {
        file: "nanobot/command/locales/palette.json",
        key: "palette.demo.title.en",
        value: "Demo — item",
        reason: 'em-dash ("—")',
      },
      {
        file: "nanobot/command/locales/palette.json",
        key: "palette.demo.description.en",
        value: "First · Second",
        reason: 'middle-dot separator ("·")',
      },
      {
        file: "webui/gallery.html",
        key: "line 2",
        value: "<title>Nanobot — gallery · preview</title>",
        reason: 'em-dash ("—")',
      },
      {
        file: "webui/gallery.html",
        key: "line 2",
        value: "<title>Nanobot — gallery · preview</title>",
        reason: 'middle-dot separator ("·")',
      },
    ]);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
