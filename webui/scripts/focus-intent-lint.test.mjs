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
