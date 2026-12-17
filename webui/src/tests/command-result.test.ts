import { describe, expect, it } from "vitest";
import { commandLabel, renderCommandResult } from "../../../packages/client-events/command-result";
import palette from "../../../nanobot/command/locales/palette.json";
import { commandPaletteLabel, loadCommandPaletteLocale } from "@/i18n/command-palette";
import { supportedLocales } from "@/i18n/config";

describe("command receipts", () => {
  it("translates a saved result without interpreting model names or raw output", () => {
    const preset = "{preset} $&";
    const result = { command: "/model", parts: [
      { key: "model.switched", values: { preset } }, { text: preset },
    ] };
    expect(renderCommandResult(result, "zh-Hant")).toBe(`已切換為 \`${preset}\`。\n${preset}`);
    expect(renderCommandResult(result, "en")).toBe(`Switched model preset to \`${preset}\`.\n${preset}`);
  });

  it("keeps optional argument syntax on the same line as its translated help", () => {
    const entry = { prefix: "/model [preset] — ", key: "palette.model.description", values: {} };
    expect(renderCommandResult({ command: "/help", parts: [entry] }, "zh-TW"))
      .toBe("/model [preset] — 檢視或切換當前模型預設");
  });

  it("uses the same command spelling for the localized goal menu and the server", () => {
    expect(commandLabel("/cancel_goal", "title", "zh-CN")).toBe("取消目标");
  });

  it("matches shared command palette labels across every supported WebUI locale", async () => {
    const commands = new Set(
      Object.keys(palette)
        .map((key) => /^palette\.([^.]+)\.(?:title|description)$/.exec(key)?.[1])
        .filter((name): name is string => Boolean(name)),
    );
    expect(commands.size).toBeGreaterThan(0);
    for (const { code } of supportedLocales) {
      await loadCommandPaletteLocale(code);
      for (const command of commands) {
        expect(commandPaletteLabel(`/${command}`, "title", code), `${code}:${command}:title`)
          .toBe(commandLabel(`/${command}`, "title", code));
        expect(commandPaletteLabel(`/${command}`, "description", code), `${code}:${command}:description`)
          .toBe(commandLabel(`/${command}`, "description", code));
      }
    }
  });
});
