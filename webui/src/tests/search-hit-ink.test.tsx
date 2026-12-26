import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockBrowserFocus } from "./browser-focus";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import { searchHitRange } from "@/components/thread/searchHitInk";
import { preloadMarkdownText } from "@/components/MarkdownText";

function rect(left: number, top: number, width: number, height: number) {
  return { x: left, y: top, left, top, width, height, right: left + width, bottom: top + height };
}

function message(content: string, role: "assistant" | "user" = "assistant") {
  return [{ id: "answer", role, content, createdAt: 1 }];
}

beforeEach(mockBrowserFocus);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("searchHitRange", () => {
  it("joins a phrase split by inline markup and skips hidden text", () => {
    const root = document.createElement("div");
    const app = document.createElement("div");
    app.setAttribute("aria-hidden", "true"); // The search dialog is still closing.
    app.append(root);
    root.innerHTML = `<p>We waited <strong>twenty</strong> minutes<span aria-hidden="true">hidden</span>.</p>`;
    expect(searchHitRange(root, "twenty minutes")?.toString()).toBe("twenty minutes");
    expect(searchHitRange(root, "minutes hidden")).toBeNull();
    expect(searchHitRange(root, "hidden")).toBeNull();
  });

  it("never matches across blocks", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>Waited twenty</p><p>minutes later</p>";
    expect(searchHitRange(root, "twenty minutes")).toBeNull();
    expect(searchHitRange(root, "twenty")?.toString()).toBe("twenty");
  });

  it("retries after stripping Markdown syntax while preserving exact literal matches", () => {
    const root = document.createElement("div");
    root.innerHTML = [
      "<h2>Heading</h2>",
      "<blockquote><p>quoted</p></blockquote>",
      "<p>We waited <strong>twenty</strong> minutes, called <code>my_func()</code> and <strong>snake_case</strong>, replaced <del>old</del>, read <a href=\"https://secret.example\">API docs</a>, 中文<em>斜体</em>测试, and 2 * 3.</p>",
    ].join("");
    expect(searchHitRange(root, "**twenty minutes**")?.toString()).toBe("twenty minutes");
    expect(searchHitRange(root, "twenty **minutes**")?.toString()).toBe("twenty minutes");
    expect(searchHitRange(root, "`my_func()`")?.toString()).toBe("my_func()");
    expect(searchHitRange(root, "**snake_case**")?.toString()).toBe("snake_case");
    expect(searchHitRange(root, "## Heading")?.toString()).toBe("Heading");
    expect(searchHitRange(root, "> quoted")?.toString()).toBe("quoted");
    expect(searchHitRange(root, "~~old~~")?.toString()).toBe("old");
    expect(searchHitRange(root, "[API docs](https://example.com)")?.toString()).toBe("API docs");
    expect(searchHitRange(root, "中文*斜体*测试")?.toString()).toBe("中文斜体测试");
    expect(searchHitRange(root, "2 * 3")?.toString()).toBe("2 * 3");
    expect(searchHitRange(root, "https://secret.example")).toBeNull();
    expect(searchHitRange(root, "**")).toBeNull();
  });
});

describe("ThreadMessages search hit highlight", () => {
  it("draws rounded rects over the matched words only and places the overlay after message surfaces", async () => {
    await preloadMarkdownText();
    vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(
      [rect(40, 100, 80, 20), rect(10, 132, 60, 20)] as unknown as DOMRectList,
    );
    const { rerender } = render(<ThreadMessages searchHitId="answer" searchHitSequence={1} searchHitQuery="twenty minutes"
      messages={message("We waited twenty minutes, then twenty minutes more before the reply landed.")} />);
    await screen.findByText(/We waited/);
    const wrapper = document.querySelector(".search-hit-content")!;
    const ink = wrapper.querySelector('[data-ink="search"]')!;
    const bubble = wrapper.querySelector("[data-assistant-message]")!;
    expect(bubble.compareDocumentPosition(ink) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const rects = [...ink.querySelectorAll("rect")];
    expect(rects.map(node => [node.getAttribute("x"), node.getAttribute("y"), node.getAttribute("rx")]))
      .toEqual([["40", "100", "4"], ["10", "132", "4"]]);
    expect(window.getSelection()?.rangeCount).toBe(0);

    rerender(<ThreadMessages searchHitId="answer" searchHitSequence={2} searchHitQuery="twenty minutes"
      messages={message("We waited twenty minutes.", "user")} />);
    await screen.findByText(/We waited/);
    const userWrapper = document.querySelector(".search-hit-content")!;
    const userInk = userWrapper.querySelector('[data-ink="search"]')!;
    const userBubble = userWrapper.querySelector("[data-user-text-bubble]")!;
    expect(userBubble.compareDocumentPosition(userInk) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(userInk.querySelectorAll("rect")).toHaveLength(2);
  });

  it("falls back to the message column when the query is missing or only matches raw Markdown", async () => {
    await preloadMarkdownText();
    vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(
      [rect(0, 0, 80, 20)] as unknown as DOMRectList,
    );
    const content = "Twenty **minutes** later, see [the docs](https://secret.example).";
    const { rerender } = render(<ThreadMessages searchHitId="answer" messages={message(content)} />);
    await screen.findByText(/Twenty/);
    const ink = () => document.querySelector('[data-ink="search"]');
    expect(ink()).toBeNull();
    expect(document.querySelector(".search-hit-content")).toHaveAttribute("data-search-hit-fallback");

    rerender(<ThreadMessages searchHitId="answer" searchHitQuery="secret.example" messages={message(content)} />);
    expect(ink()).toBeNull();
    expect(document.querySelector(".search-hit-content")).toHaveAttribute("data-search-hit-fallback");

    rerender(<ThreadMessages searchHitId="answer" searchHitQuery="unrelated" messages={message(content)} />);
    expect(ink()).toBeNull();
    expect(document.querySelector(".search-hit-content")).toHaveAttribute("data-search-hit-fallback");

    rerender(<ThreadMessages searchHitId="answer" searchHitSequence={2} searchHitQuery="**twenty** minutes"
      messages={message(content)} />);
    expect(ink()?.querySelectorAll("rect")).toHaveLength(1);
    expect(document.querySelector("[data-search-hit-fallback]")).toBeNull();

    rerender(<ThreadMessages searchHitId="answer" searchHitSequence={3} searchHitQuery="`minutes`"
      messages={message(content)} />);
    expect(ink()?.querySelectorAll("rect")).toHaveLength(1);
    expect(document.querySelector("[data-search-hit-fallback]")).toBeNull();

    rerender(<ThreadMessages messages={message(content)} />);
    expect(ink()).toBeNull();
    expect(document.querySelector("[data-search-hit-fallback]")).toBeNull();
  });

  it("stops measuring after the fade and restarts on another jump to the same words", async () => {
    await preloadMarkdownText();
    const rects = vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(
      [rect(0, 0, 80, 20)] as unknown as DOMRectList,
    );
    const jump = (sequence: number) => <ThreadMessages searchHitId="answer" searchHitSequence={sequence}
      searchHitQuery="needle" messages={message("Find needle")} />;
    vi.useFakeTimers();
    try {
      const { rerender } = render(jump(1));
      const row = document.querySelector(".search-hit-content")!;
      expect(row.querySelector("svg rect")).not.toBeNull();
      act(() => { vi.advanceTimersByTime(3100); });
      rects.mockClear();
      await act(async () => { screen.getByText("Find needle").append(" again"); });
      expect(rects).not.toHaveBeenCalled();
      expect(row.querySelector("svg rect")).toBeNull();
      rerender(jump(2));
      expect(row.querySelector("svg rect")).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("re-evaluates highlight when rendered content mutates without resizing", async () => {
    await preloadMarkdownText();
    vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(
      [rect(0, 0, 80, 20)] as unknown as DOMRectList,
    );
    render(<ThreadMessages searchHitId="answer" searchHitSequence={1} searchHitQuery="secret.example"
      messages={message("See secret.example")} />);
    const paragraph = await screen.findByText(/secret\.example/);
    expect(document.querySelector('[data-ink="search"]')).not.toBeNull();
    expect(document.querySelector("[data-search-hit-fallback]")).toBeNull();

    await act(async () => {
      paragraph.innerHTML = 'See <a href="https://secret.example/ref">the docs</a>';
    });
    await waitFor(() => {
      expect(document.querySelector('[data-ink="search"]')).toBeNull();
      expect(document.querySelector(".search-hit-content")).toHaveAttribute("data-search-hit-fallback");
    });
  });
});
