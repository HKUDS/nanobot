import { act, cleanup, render, screen } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { parseMarkdownIntoBlocks } from "streamdown";
import { MarkdownText, preloadMarkdownText } from "@/components/MarkdownText";
import { MessageBubble } from "@/components/MessageBubble";
import { DEFAULT_LOCAL_PREFS, writeLocalPreferences } from "@/lib/local-preferences";
import { parseMathAwareMarkdownBlocks } from "@/lib/markdown-streaming-blocks";
import { hasActiveStreamingFrames } from "@/lib/streaming-frame-loop";
import {
  createPaceState,
  splitRevealUnits,
  stabilizeStreamingMarkdown,
  stepPaceState,
  STREAM_REVEAL_DEFAULTS,
} from "@/lib/streaming-reveal";
import type { UIMessage } from "@/lib/types";

describe("streaming reveal algorithms", () => {
  it("splits letter, word (with CJK closing punctuation), and phrase units accurately", () => {
    const letters = splitRevealUnits("Hi你好", "letter").map((u) => u.text);
    expect(letters).toEqual(["H", "i", "你", "好"]);

    const words = splitRevealUnits("Hello world! 你好，世界。", "word").map((u) => u.text);
    expect(words).toEqual(["Hello ", "world! ", "你", "好，", "世", "界。"]);

    const phrases = splitRevealUnits(
      "Value is 3.14 and 1,000 in a.b, visit https://example.com. Next tail",
      "phrase",
    );
    expect(phrases.map((p) => [p.text, p.complete])).toEqual([
      ["Value is 3.14 and 1,000 in a.b, ", true],
      ["visit https://example.com. ", true],
      ["Next tail", false],
    ]);

    const cjkPhrases = splitRevealUnits("春风拂面，花开满园。未完待续", "phrase");
    expect(cjkPhrases.map((p) => [p.text, p.complete])).toEqual([
      ["春风拂面，", true],
      ["花开满园。", true],
      ["未完待续", false],
    ]);
  });

  it("paces uneven bursts smoothly and finishes remaining backlog within ~0.3 s on stream end", () => {
    const source = "The quick brown fox jumps over the lazy dog and keeps running through the forest.";
    const state = createPaceState(0, STREAM_REVEAL_DEFAULTS.speedCps);

    const first = stepPaceState(state, source, true, "word", 0.016);
    expect(first.revealed).toBeLessThan(source.length);
    expect(first.settled).toBe(false);

    for (let i = 0; i < 10; i += 1) {
      stepPaceState(state, source, true, "word", 0.016);
    }
    const midRevealed = state.revealed;
    expect(midRevealed).toBeGreaterThan(first.revealed);
    expect(midRevealed).toBeLessThan(source.length);

    let elapsed = 0;
    let settled = false;
    while (elapsed < 0.4 && !settled) {
      elapsed += 0.016;
      settled = stepPaceState(state, source, false, "word", 0.016).settled;
    }
    expect(settled).toBe(true);
    expect(state.revealed).toBe(source.length);
    expect(elapsed).toBeLessThanOrEqual(0.36);
  });

  it("holds incomplete phrases while streaming until punctuation arrives", () => {
    const state = createPaceState(0, 110);
    const partial = "Waiting for the end of this phrase";
    const step1 = stepPaceState(state, partial, true, "phrase", 0.05);
    expect(step1.revealed).toBe(0);
    expect(step1.hasPendingBacklog).toBe(false);

    const complete = `${partial}, and another`;
    let revealed = 0;
    for (let i = 0; i < 20; i += 1) {
      revealed = stepPaceState(state, complete, true, "phrase", 0.016).revealed;
    }
    expect(complete.slice(0, revealed)).toBe(`${partial}, `);
  });

  it("stabilizes in-progress Markdown code blocks, tables, and half-written markers", () => {
    expect(stabilizeStreamingMarkdown("Intro\n\n```ts", true)).toBe("Intro");
    expect(stabilizeStreamingMarkdown("Intro\n\n```ts\n", true)).toBe("Intro");
    expect(stabilizeStreamingMarkdown("Intro\n\n```ts\nconst x = 1", true)).toBe(
      "Intro\n\n```ts\nconst x = 1",
    );

    expect(stabilizeStreamingMarkdown("Summary\n\n| A | B |", true)).toBe("Summary");
    expect(stabilizeStreamingMarkdown("Summary\n\n| A | B |\n| --- | ---", true)).toBe("Summary");
    expect(stabilizeStreamingMarkdown("Summary\n\n| A | B |\n| --- | --- |\n| 1 | 2 |", true)).toBe(
      "Summary\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
    );

    expect(stabilizeStreamingMarkdown("Hello **", true)).toBe("Hello ");
    expect(stabilizeStreamingMarkdown("Hello `", true)).toBe("Hello ");
    expect(stabilizeStreamingMarkdown("Hello **bold**", true)).toBe("Hello **bold**");

    expect(stabilizeStreamingMarkdown("Hello **", false)).toBe("Hello **");
  });

  it("matches parseMarkdownIntoBlocks across incremental streaming prefixes of non-math documents and footnotes", () => {
    const doc = [
      "# Overview",
      "",
      "First paragraph with **bold**, [link](https://example.com), and [ref].",
      "",
      "",
      "```ts",
      "const value = 42;",
      "",
      "const next = 43;",
      "```",
      "",
      "---",
      "",
      "- list item one ",
      "",
      "- list item two",
      "",
      "> quoted block",
      "",
      "    indented code line 1",
      "",
      "    indented code line 2",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "Setext Title",
      "------------",
      "",
      "<div>",
      "",
      "html inner",
      "",
      "</div>",
      "",
      "[ref]: https://example.com",
      "",
      "~~~md",
      "```tilde block```",
      "~~~",
      "",
      "Trailing note with footnote[^1].",
      "",
      "[^1]: Footnote body.",
    ].join("\n");

    for (let end = 1; end <= doc.length; end += 1) {
      const prefix = doc.slice(0, end);
      expect(parseMathAwareMarkdownBlocks(prefix)).toEqual(parseMarkdownIntoBlocks(prefix));
    }
    expect(parseMathAwareMarkdownBlocks(doc)).toEqual(parseMarkdownIntoBlocks(doc));
  });

  it("keeps incremental fence caching in stabilizeStreamingMarkdown exact across prefixes and resets", () => {
    const sample = [
      "Intro paragraph.",
      "",
      "```ts",
      "const a = 1;",
      "```",
      "",
      "~~~py",
      "x = 2",
      "~~~",
      "",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "Tail **bold**",
    ].join("\n");

    for (let end = 1; end <= sample.length; end += 1) {
      const prefix = sample.slice(0, end);
      const cachedResult = stabilizeStreamingMarkdown(prefix, true);
      // Force cache reset with an unrelated document, then re-evaluate cold.
      stabilizeStreamingMarkdown("unrelated reset", true);
      const coldResult = stabilizeStreamingMarkdown(prefix, true);
      expect(cachedResult).toBe(coldResult);
    }
  });
});

describe("streaming Blur-in UI", () => {
  beforeAll(preloadMarkdownText);

  afterEach(() => {
    cleanup();
    MotionGlobalConfig.skipAnimations = true;
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("paces MarkdownText, animates Blur-in spans without state churn, and unwraps to plain text once settled", async () => {
    MotionGlobalConfig.skipAnimations = false;
    writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, streamingTextMode: "word" });

    let now = 1000;
    let nextId = 1;
    const frames = new Map<number, FrameRequestCallback>();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++;
      frames.set(id, cb);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });

    const stepFrame = (ms: number) => {
      now += ms;
      const queued = Array.from(frames.entries());
      frames.clear();
      for (const [, cb] of queued) cb(now);
    };

    const { container, rerender } = render(
      <MarkdownText streaming preserveStreamingLayout>
        {""}
      </MarkdownText>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    rerender(
      <MarkdownText streaming preserveStreamingLayout>
        {"Hello world from nanobot."}
      </MarkdownText>,
    );

    for (let i = 0; i < 8; i += 1) {
      act(() => stepFrame(16));
    }
    const activeSpans = container.querySelectorAll<HTMLElement>("[data-stream-blur-unit]");
    expect(activeSpans.length).toBeGreaterThan(0);
    expect(activeSpans[activeSpans.length - 1]).toHaveClass("stream-blur-unit");

    vi.useFakeTimers();
    rerender(
      <MarkdownText streaming={false} preserveStreamingLayout>
        {"Hello world from nanobot."}
      </MarkdownText>,
    );

    for (let i = 0; i < 40; i += 1) {
      act(() => stepFrame(16));
    }
    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(container.textContent).toBe("Hello world from nanobot.");
    expect(container.querySelectorAll("[data-stream-blur-unit]")).toHaveLength(0);
    expect(hasActiveStreamingFrames()).toBe(false);
  });

  it("numbers each new code line before the fence closes, without replaying the first line", async () => {
    MotionGlobalConfig.skipAnimations = false;
    const stream = (code: string) => <MarkdownText streaming>{"```ts\n" + code}</MarkdownText>;
    const { rerender } = render(stream("one"));
    const plain = await screen.findByTestId("plain-code-fallback");
    expect(plain).toHaveTextContent(/^one$/);
    const first = screen.getByText("one");

    rerender(stream("one\ntwo"));
    await screen.findByText("2");
    expect(plain).toHaveTextContent(/^1one\s*2/);
    expect(screen.getByText("one")).toBe(first);

    rerender(stream("one\ntwo\nthree"));
    await screen.findByText("3");
    expect(plain).toHaveTextContent(/^1one\s*2two\s*3/);
  });

  it("preserves inline interactive element identity and focus when Blur-in settles", async () => {
    MotionGlobalConfig.skipAnimations = false;
    writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, streamingTextMode: "letter" });
    vi.useFakeTimers();

    const { container, rerender } = render(
      <MarkdownText streaming preserveStreamingLayout>
        {"See [nanobot docs](https://example.com) for details."}
      </MarkdownText>,
    );

    const linkBefore = container.querySelector<HTMLAnchorElement>("a[href='https://example.com']");
    expect(linkBefore).not.toBeNull();
    linkBefore!.focus();
    expect(document.activeElement).toBe(linkBefore);

    rerender(
      <MarkdownText streaming={false} preserveStreamingLayout>
        {"See [nanobot docs](https://example.com) for details."}
      </MarkdownText>,
    );

    act(() => {
      vi.advanceTimersByTime(600);
    });

    const linkAfter = container.querySelector<HTMLAnchorElement>("a[href='https://example.com']");
    expect(linkAfter).toBe(linkBefore);
    expect(document.activeElement).toBe(linkBefore);
  });

  it("marks assistant messages aria-busy while streaming and announces completion politely once", () => {
    const base: UIMessage = {
      id: "a-sr",
      role: "assistant",
      content: "Working on answer",
      isStreaming: true,
      createdAt: Date.now(),
    };
    const { container, rerender } = render(<MessageBubble message={base} />);
    const root = container.querySelector("[data-assistant-message]");
    expect(root).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("Assistant finished replying")).not.toBeInTheDocument();

    rerender(<MessageBubble message={{ ...base, isStreaming: false }} />);
    expect(root).not.toHaveAttribute("aria-busy");
    expect(screen.getByText("Assistant finished replying")).toHaveAttribute("aria-live", "polite");
  });
});
