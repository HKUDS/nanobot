import { describe, expect, it } from "vitest";

import { deriveTitle, visibleSessionPreview } from "@/lib/format";
import { historyContentSnapshot, projectWebuiThreadMessages, sameHistoryContent } from "@/lib/thread-display-projection";
import { deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import type { UIMessage } from "@/lib/types";

const STARTED_AT = Date.UTC(2026, 6, 25, 12, 34, 0);

function message(
  role: UIMessage["role"],
  overrides: Partial<Omit<UIMessage, "role">> = {},
): UIMessage {
  return {
    id: role,
    role,
    content: role,
    createdAt: STARTED_AT,
    ...overrides,
  };
}

describe("title derivation and command projection", () => {
  it("derives titles cleanly across grapheme boundaries, greetings, commands, and previews", () => {
    const prefix = "甲".repeat(56);
    for (const derive of [deriveTitle, deriveTemporaryChatTitle]) {
      for (const character of ["𠮷", "🚀", "👩‍💻", "e\u0301"]) {
        expect(derive(`${prefix}${character}继续讨论下去`, "Chat"), `${derive.name} ${character}`).toBe(`${prefix}…`);
      }
      expect(derive(`${prefix}🚀OK`, "Chat"), derive.name).toBe(`${prefix}🚀OK`);
    }
    expect(deriveTitle("你好！", "新建会话")).toBe("你好！");
    expect(deriveTitle("/model fast", "New chat")).toBe("/model fast");
    expect(deriveTitle("  ", "New chat")).toBe("New chat");
    expect(visibleSessionPreview("Switched model preset to `fast`.")).toBe("Switched model preset to `fast`.");
    expect(deriveTitle("## Model\n- Current model: `gpt-5.5`", "New chat")).toBe("## Model - Current model: `gpt-5.5`");
  });
});

describe("projectWebuiThreadMessages", () => {
  it("reuses historical rows, filters silent commands, and preserves compact command replies", () => {
    const prompt: UIMessage = { id: "u", role: "user", content: "hello", createdAt: 100 };
    const answer: UIMessage = { id: "a", role: "assistant", content: "world", latencyMs: 50, createdAt: 120 };
    const first = projectWebuiThreadMessages([prompt, answer]);
    const second = projectWebuiThreadMessages([prompt, answer, { id: "next", role: "user", content: "next", createdAt: 200 }]);
    expect(second[1]).toBe(first[1]);
    expect(projectWebuiThreadMessages([{ ...prompt, createdAt: 200 }, answer])[1].completedAt).toBe(250);

    const commandVisible = projectWebuiThreadMessages([
      message("user", { id: "model", content: "/model fast", turnId: "model-turn" }),
      message("assistant", {
        id: "model-reply",
        content: "Switched model preset to fast.",
        turnId: "model-turn",
      }),
      message("user", { id: "silent", content: "/restart", turnId: "webui-system:restart" }),
      message("assistant", {
        id: "reply",
        content: "This unrelated reply stays visible.",
        turnId: "other-turn",
      }),
    ]);
    expect(commandVisible.map(({ content }) => content)).toEqual([
      "/model fast", "Switched model preset to fast.", "This unrelated reply stays visible.",
    ]);

    const compactRows = [
      message("user", { content: " /COMPACT ", turnId: "compact" }),
      message("assistant", { content: "Nothing to compact.", turnId: "compact" }),
      message("assistant", {
        content: "Unable to compact context. Check the logs and try again.", turnId: "compact",
      }),
      message("assistant", { content: "Nothing to compact.", turnId: "unrelated" }),
      message("assistant", { content: "Nothing to compact." }),
      message("assistant", { content: "Nothing to compact.", turnId: "compact", isStreaming: true }),
      message("assistant", { content: "Quoted: Nothing to compact.", turnId: "compact" }),
    ];
    const projected = projectWebuiThreadMessages(compactRows);
    expect(projected.map(({ content }) => content)).toEqual(compactRows.map(({ content }) => content));
    expect(projectWebuiThreadMessages(projected)).toEqual(projected);
  });

  it("derives or preserves completion timestamps according to turn and proactive metadata", () => {
    const firstOutputAt = STARTED_AT + 5_000;
    const latencyMs = 13_000;

    // Matching user turn
    const matched = projectWebuiThreadMessages([
      message("user", { turnId: "turn-1" }),
      message("assistant", { turnId: "turn-1", createdAt: firstOutputAt, latencyMs }),
    ]);
    expect(matched[1]?.completedAt).toBe(STARTED_AT + latencyMs);
    expect(matched[1]?.completedAt).not.toBe(firstOutputAt + latencyMs);

    // Exact live completion time preserved
    const completedAt = STARTED_AT + 13_000;
    const live = projectWebuiThreadMessages([
      message("user", { turnId: "turn-1" }),
      message("assistant", { turnId: "turn-1", latencyMs, completedAt, createdAt: firstOutputAt }),
    ]);
    expect(live[1]?.completedAt).toBe(completedAt);

    // Different turn is not borrowed
    const mismatched = projectWebuiThreadMessages([
      message("user", { turnId: "turn-1" }),
      message("assistant", { turnId: "turn-2", latencyMs, createdAt: STARTED_AT + 60_000 }),
    ]);
    expect(mismatched[1]?.completedAt).toBeUndefined();

    // Nearest user start when turn metadata is absent
    const nearest = projectWebuiThreadMessages([
      message("user"),
      message("assistant", { latencyMs, createdAt: firstOutputAt }),
    ]);
    expect(nearest[1]?.completedAt).toBe(STARTED_AT + latencyMs);

    // Proactive cron messages do not attach previous user turn
    const proactive = projectWebuiThreadMessages([
      message("user"),
      message("assistant", { source: { kind: "cron" }, latencyMs, createdAt: STARTED_AT + 26 * 60_000 }),
    ]);
    expect(proactive[1]?.completedAt).toBeUndefined();
  });
});

describe("history content admission", () => {
  it("compares visible content, hidden placeholders, fork boundaries, tool payloads, and media", () => {
    // 1. Displayed answers independent of replay identities and completion telemetry
    const beforeAnswer = historyContentSnapshot([message("assistant", { content: "First\n\nSecond" })], null);
    const afterAnswer = historyContentSnapshot([
      message("assistant", { id: "slice-1", content: "First", turnId: "turn-1", turnSeq: 1 }),
      message("assistant", { id: "slice-2", content: "Second", turnId: "turn-1", turnSeq: 2,
        completedAt: STARTED_AT + 1000, latencyMs: 1000, usage: { total_tokens: 42 } }),
    ], null);
    expect(sameHistoryContent(beforeAnswer, afterAnswer)).toBe(true);
    expect(sameHistoryContent(afterAnswer, historyContentSnapshot([
      message("assistant", { content: "First\n\nSecond\n\nThird" }),
    ], null))).toBe(false);

    // 2. Hidden transport placeholders vs preserved subagent creation traces
    const prompt = message("user");
    const beforePlaceholder = historyContentSnapshot([prompt], null);
    const afterPlaceholder = historyContentSnapshot([prompt,
      message("assistant", { content: "", completedAt: STARTED_AT + 1000 }),
    ], null);
    expect(sameHistoryContent(beforePlaceholder, afterPlaceholder)).toBe(true);
    const withSubagentCreate = historyContentSnapshot([prompt,
      message("assistant", { content: 'subagent({"action":"create"})', kind: "trace",
        toolEvents: [{ name: "subagent", phase: "end", arguments: { action: "create" } }] }),
    ], null);
    expect(sameHistoryContent(beforePlaceholder, withSubagentCreate)).toBe(false);

    // 3. Visible fork boundary without treating leading marker as content
    const rows = [message("user"), message("assistant")];
    const beforeFork = historyContentSnapshot(rows, null);
    expect(sameHistoryContent(beforeFork, historyContentSnapshot(rows, 0))).toBe(true);
    expect(sameHistoryContent(beforeFork, historyContentSnapshot(rows, 1))).toBe(false);

    // 4. Nested tool payloads by content, including results and attachments
    const tool = { name: "read_file", phase: "end", arguments: { path: "test.txt" },
      result: { lines: ["first", "second"], truncated: false } };
    const trace = message("assistant", { content: "read_file(test.txt)", kind: "trace", toolEvents: [tool] });
    const beforeTool = historyContentSnapshot([trace], null);
    const replay = { ...trace, id: "replayed", toolEvents: [{ ...tool,
      arguments: { path: "test.txt" }, result: { truncated: false, lines: ["first", "second"] } }] };
    expect(sameHistoryContent(beforeTool, historyContentSnapshot([replay], null))).toBe(true);
    for (const changed of [
      { ...tool, result: { lines: ["first", "changed"], truncated: false } },
      { ...tool, result: { lines: ["first"], truncated: false } },
      { ...tool, result: null, error: "Not found" },
      { ...tool, files: [{ name: "test.txt", url: "/files/test.txt" }] },
    ]) {
      expect(sameHistoryContent(beforeTool, historyContentSnapshot([{ ...trace, toolEvents: [changed] }], null))).toBe(false);
    }

    // 5. Newly available media without relying on new message identities
    const original = message("user", { images: [{ name: "picture.png" }] });
    const beforeMedia = historyContentSnapshot([original], null);
    expect(sameHistoryContent(beforeMedia, historyContentSnapshot([
      { ...original, images: [{ name: "picture.png", url: undefined }] },
    ], null))).toBe(true);
    expect(sameHistoryContent(beforeMedia, historyContentSnapshot([
      { ...original, images: [{ name: "picture.png", url: "/files/picture.png" }] },
    ], null))).toBe(false);
  });
});
