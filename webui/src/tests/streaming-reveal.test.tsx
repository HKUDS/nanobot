import { act, cleanup, render, screen } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { MarkdownText, preloadMarkdownText } from "@/components/MarkdownText";
import { MessageBubble } from "@/components/MessageBubble";
import { DEFAULT_LOCAL_PREFS, writeLocalPreferences } from "@/lib/local-preferences";
import { hasActiveStreamingFrames } from "@/lib/streaming-frame-loop";
import {
  computeBlurInStyle,
  createPaceState,
  easeOutCubicBezier,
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

    // In word mode, English splits by word and CJK reveals character-by-character
    // with closing punctuation kept attached to the preceding character.
    const words = splitRevealUnits("Hello world! 你好，世界。", "word").map((u) => u.text);
    expect(words).toEqual(["Hello ", "world! ", "你", "好，", "世", "界。"]);

    // Phrase mode groups up to punctuation, keeps trailing fragment incomplete,
    // and never breaks numbers, identifiers, or URLs.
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

    // Step 1 frame (16ms) while streaming: should only reveal a small leading prefix, not the whole burst.
    const first = stepPaceState(state, source, true, "word", 0.016);
    expect(first.revealed).toBeLessThan(source.length);
    expect(first.settled).toBe(false);

    // Simulate 10 frames (~160ms) while streaming.
    for (let i = 0; i < 10; i += 1) {
      stepPaceState(state, source, true, "word", 0.016);
    }
    const midRevealed = state.revealed;
    expect(midRevealed).toBeGreaterThan(first.revealed);
    expect(midRevealed).toBeLessThan(source.length);

    // Stream ends: remaining backlog should finish cleanly within ~0.35 s.
    let elapsed = 0;
    let settled = false;
    while (elapsed < 0.4 && !settled) {
      elapsed += 0.016;
      const step = stepPaceState(state, source, false, "word", 0.016);
      settled = step.settled;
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

  it("computes Blur-in curves sharp by 60% duration and blur-free under reduced motion", () => {
    expect(easeOutCubicBezier(0)).toBe(0);
    expect(easeOutCubicBezier(1)).toBe(1);
    expect(easeOutCubicBezier(0.5)).toBeGreaterThan(0.5);

    const start = computeBlurInStyle(0, false);
    expect(start.opacity).toBe(0);
    expect(start.blurEm).toBeCloseTo(STREAM_REVEAL_DEFAULTS.blurRadiusEm, 4);

    // At 60% of 400ms (240ms), blur must already be 0 while opacity is still < 1.
    const atSharp = computeBlurInStyle(240, false);
    expect(atSharp.blurEm).toBe(0);
    expect(atSharp.opacity).toBeLessThan(1);
    expect(atSharp.opacity).toBeGreaterThan(0.7);
    expect(atSharp.settled).toBe(false);

    const done = computeBlurInStyle(400, false);
    expect(done.opacity).toBe(1);
    expect(done.blurEm).toBe(0);
    expect(done.settled).toBe(true);

    // Reduced motion: zero blur at all times, settles at 150ms.
    const rmStart = computeBlurInStyle(0, true);
    expect(rmStart.blurEm).toBe(0);
    const rmMid = computeBlurInStyle(75, true);
    expect(rmMid.blurEm).toBe(0);
    expect(rmMid.opacity).toBeGreaterThan(0.5);
    expect(computeBlurInStyle(150, true).settled).toBe(true);
  });

  it("stabilizes in-progress Markdown code blocks, tables, and half-written markers", () => {
    // Code block held until first complete line has a newline.
    expect(stabilizeStreamingMarkdown("Intro\n\n```ts\nconst x = 1", true)).toBe("Intro");
    expect(stabilizeStreamingMarkdown("Intro\n\n```ts\nconst x = 1\n", true)).toBe(
      "Intro\n\n```ts\nconst x = 1\n",
    );

    // Table held until header and separator rows are complete.
    expect(stabilizeStreamingMarkdown("Summary\n\n| A | B |", true)).toBe("Summary");
    expect(stabilizeStreamingMarkdown("Summary\n\n| A | B |\n| --- | ---", true)).toBe("Summary");
    expect(stabilizeStreamingMarkdown("Summary\n\n| A | B |\n| --- | --- |\n| 1 | 2 |", true)).toBe(
      "Summary\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
    );

    // Half-written trailing markers hidden without stripping balanced markers.
    expect(stabilizeStreamingMarkdown("Hello **", true)).toBe("Hello ");
    expect(stabilizeStreamingMarkdown("Hello `", true)).toBe("Hello ");
    expect(stabilizeStreamingMarkdown("Hello **bold**", true)).toBe("Hello **bold**");

    // Non-streaming returns untouched.
    expect(stabilizeStreamingMarkdown("Hello **", false)).toBe("Hello **");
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
        {"Hello world from nanobot."}
      </MarkdownText>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Advance several frames while streaming to reveal words and observe blur-in spans.
    for (let i = 0; i < 8; i += 1) {
      act(() => stepFrame(16));
    }
    const activeSpans = container.querySelectorAll<HTMLElement>("[data-stream-blur-unit]");
    expect(activeSpans.length).toBeGreaterThan(0);
    expect(activeSpans[activeSpans.length - 1]).toHaveClass("stream-blur-unit");

    // End the stream and advance frame-by-frame past finish drain (~300ms) + blur-in settle (400ms).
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

    // Once settled: full text visible, ZERO leftover blur spans, and rAF loop stopped.
    expect(container.textContent).toBe("Hello world from nanobot.");
    expect(container.querySelectorAll("[data-stream-blur-unit]")).toHaveLength(0);
    expect(hasActiveStreamingFrames()).toBe(false);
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
