import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const eslint = new ESLint({
  cwd: fileURLToPath(new URL("../../", import.meta.url)),
  overrideConfigFile: "webui/eslint.config.js",
});

test("client code cannot infer navigation intent from native focus selectors", async () => {
  for (const filePath of ["webui/src/control.tsx", "nanobot/channels/example/webui/control.tsx"]) {
    const [result] = await eslint.lintText(`
      button.matches(":focus-visible");
      panel.querySelector(\`button:focus-visible\`);
      button.focus();
      hasKeyboardFocusIntent(button.ownerDocument);
    `, { filePath });
    expect(result.messages.filter(message => message.ruleId === "no-restricted-syntax").map(message => message.line)).toEqual([2, 3]);
  }
});

test("client code cannot paint focus rings with ungated focus or focus-within utilities", async () => {
  for (const filePath of [
    "webui/src/components/SearchRow.tsx",
    "webui/src/dev/gallery/SearchPreview.tsx",
    "nanobot/channels/example/webui/SearchRow.tsx",
  ]) {
    const [result] = await eslint.lintText(`
      export function SearchRow() {
        return (
          <>
            <div className="focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/75" />
            <div className="focus:outline focus:outline-2 focus:outline-ring" />
            <div className="group-focus:ring-2" />
            <div className="has-[:focus-visible]:ring-2" />
            <div className="[&_input:focus-visible]:ring-2" />
            <div className={\`dark:focus-within:outline-2\`} />
            <div className="focus-visible:ring-2 group-focus-visible:ring-2 peer-focus-visible:ring-2 has-focus-visible:ring-2" />
            <input className="focus:outline-none focus:[outline:0] forced-colors:focus:[outline:auto] contrast-more:focus:outline-2" />
            <div className="focus-within:bg-muted/50 focus-within:opacity-100 focus:ring-0" />
          </>
        );
      }
    `, { filePath });
    expect(result.messages.filter(message => message.ruleId === "no-restricted-syntax").map(message => message.line)).toEqual([5, 6, 7, 8, 9, 10]);
  }
});
