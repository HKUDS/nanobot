import { describe, expect, it } from "vitest";

import { splitCapabilityMentionSegments } from "@/components/CliAppMentionText";
import { composerCompositionSegments, composerMentionLabel, composerMentionText, editComposerMentionText, mentionTextOffset } from "@/lib/composer-mention-text";
import type { CliAppInfo } from "@/lib/types";

const apps = [
  ["linear", "Linear"], ["drawio", "Draw.io"], ["drive", "Google Drive"],
  ["iterm2", "iTerm2"], ["gimp", "GIMP"], ["custom", "本地应用"],
  ["blank", "  "], ["first", "Same Name"], ["second", "Same Name"],
].map(([name, display_name]) => ({ name, display_name, installed: true }) as CliAppInfo);
const project = (raw: string) => composerMentionText(splitCapabilityMentionSegments(raw, apps));

describe("composer mention display text", () => {
  it("preserves mention identities during IME composition, cancellation, and duplicate display names", () => {
    const text = project("@drive next");
    expect(editComposerMentionText(text, text.display, 4, { start: 4, end: 4 }).value)
      .toBe("@drive next");
    expect(editComposerMentionText(text, text.display, 13, { start: 0, end: 13 }).value)
      .toBe("@drive next");

    const original = splitCapabilityMentionSegments("@linear @drive", apps);
    const compositionCases: Array<[string, number, number, string[]]> = [
      ["n @Linear @Google Drive", 0, 0, ["linear", "drive"]],
      ["@Linear n @Google Drive", 8, 8, ["linear", "drive"]],
      ["@Linear @Google Drive n", 21, 21, ["linear", "drive"]],
      ["@Lin中ear @Google Drive", 4, 4, ["drive"]],
      ["中 @Google Drive", 0, 7, ["drive"]],
    ];
    for (const [display, start, end, names] of compositionCases) {
      const segments = composerCompositionSegments(original, display, { start, end });
      expect(segments.map(composerMentionLabel).join(""), display).toBe(display);
      expect(segments.flatMap((segment) => (segment.kind === "cli" ? [segment.app.name] : [])), display).toEqual(names);
    }

    const dupOriginal = splitCapabilityMentionSegments("@first @second", apps);
    const dupSegments = composerCompositionSegments(dupOriginal, "中 @Same Name", { start: 0, end: 10 });
    expect(dupSegments.map(composerMentionLabel).join("")).toBe("中 @Same Name");
    expect(dupSegments.flatMap((segment) => (segment.kind === "cli" ? [segment.app.name] : []))).toEqual(["second"]);
    expect(composerCompositionSegments(dupOriginal, "@Same Name @Same Name")).toBe(dupOriginal);
  });

  it("formats brand spelling, logo gaps, and maps offsets cleanly across mentions and text", () => {
    const app = { ...apps[0], logo_url: "https://example.invalid/linear.svg" };
    const logoText = composerMentionText(splitCapabilityMentionSegments("@linear next", [app]));
    expect(logoText.display).toBe("@\u00a0Linear next");
    expect(logoText.raw).toBe("@linear next");
    expect(mentionTextOffset(logoText, 8, "toRaw")).toBe(7);
    expect(mentionTextOffset(logoText, 7, "toDisplay")).toBe(8);
    expect(editComposerMentionText(logoText, "@\u00a0Linear! next", 9, { start: 8, end: 8 }))
      .toEqual({ value: "@linear! next", cursor: 8, anchors: [] });

    const raw = "@linear @drawio @drive @iterm2 @gimp @custom @blank @unknown";
    const branded = project(raw);
    expect(branded.raw).toBe(raw);
    expect(branded.display).toBe("@Linear @Draw.io @Google Drive @iTerm2 @GIMP @本地应用 @blank @unknown");

    const mapped = project("请用 @drive 和 @drawio 处理\n文件");
    for (let pos = 0; pos <= mapped.raw.length; pos++) {
      if (mapped.mentions.some((mention) => pos > mention.start && pos < mention.end)) continue;
      expect(mentionTextOffset(mapped, mentionTextOffset(mapped, pos, "toDisplay"), "toRaw"), `offset ${pos}`).toBe(pos);
    }
  });

  it("edits display text and selected mentions without rewriting untouched mentions", () => {
    const editCases: Array<[string, string, number, string]> = [
      ["@drive", "@Google Drive hello", 19, "@drive hello"],
      ["@drive done", "@Google Drive !done", 15, "@drive !done"],
      ["@drive @drawio", "@Google Drive  @Draw.io", 14, "@drive  @drawio"],
      ["@drive done", "@Google Driv done", 12, " done"],
      ["@drive done", "@oogle Drive done", 1, " done"],
      ["@drive done", "@Google XDrive done", 9, "X done"],
      ["@drive @drawio", "@Google Drive\n@Draw.io", 14, "@drive\n@drawio"],
      ["@first @second", "@Same Name @Same Name!", 21, "@first @second!"],
    ];
    for (const [raw, display, caret, expected] of editCases) {
      expect(editComposerMentionText(project(raw), display, caret).value, `${raw} -> ${display}`).toBe(expected);
    }

    expect(editComposerMentionText(project("@drive"), "@linear", 7, { start: 0, end: 13 }))
      .toEqual({ value: "@linear", cursor: 7, anchors: [] });
  });
});
