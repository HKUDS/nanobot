import { act, render, waitFor, screen, cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi, describe, beforeAll } from "vitest";
import { DisplayMath, MIN_DISPLAY_MATH_SCALE } from "@/components/DisplayMath";
import { resetFontsReadyForTests } from "@/lib/fonts-ready";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remend from "remend";
import { parseMarkdownIntoBlocks } from "streamdown";
import { unified } from "unified";
import { parseMathAwareMarkdownBlocks } from "@/lib/markdown-streaming-blocks";
import { remarkTexMath } from "@/lib/remark-tex-math";
import mixedMathFixture from "@/tests/fixtures/markdown-math-mixed.md?raw";
import { MarkdownText, preloadMarkdownText } from "@/components/MarkdownText";
import { CodeTokens } from "@/components/CodeTokens";
import { codeHighlight } from "@/lib/code-highlighter";
import { PlainDiffLines } from "@/components/thread/activity/DiffSyntaxHighlight";
import { PierreFileDiff, getDiffMetadata } from "@/components/thread/activity/PierreFileDiff";
import { cancelDiffRender, scheduleDiffRender } from "@/components/thread/activity/diff-render-batch";
import { DIFF_GAP_HEIGHT, diffRenderWindow, diffRowOffsets } from "@/components/thread/activity/diff-render-window";
import { parseRenderableFileDiff } from "@/lib/file-diff";
import { ViewportCodeRows } from "@/components/ViewportCodeRows";
import { WebLink } from "@/components/WebLink";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { AgentActivityCluster } from "@/components/thread/AgentActivityCluster";

describe("display-math", () => {
  let availableWidth: number;
  let formulaWidth: number;
  let formulaHeight: number;
  let resize: () => void;
  let tagWidth: number;
  let observerCreations: number;
  let rafQueue: Array<{ id: number; callback: FrameRequestCallback }>;
  let nextRafId: number;

  function installControlledRaf() {
    rafQueue = [];
    nextRafId = 1;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, callback });
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      rafQueue = rafQueue.filter((entry) => entry.id !== id);
    });
  }

  function flushAnimationFrames() {
    act(() => {
      while (rafQueue.length > 0) {
        const pending = rafQueue.splice(0, rafQueue.length);
        for (const entry of pending) entry.callback(performance.now());
      }
    });
  }

  beforeEach(() => {
    resetFontsReadyForTests();
    availableWidth = 1000;
    formulaWidth = 800;
    formulaHeight = 80;
    tagWidth = 40;
    observerCreations = 0;
    installControlledRaf();
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("math-fit") ? availableWidth : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("tag")) return tagWidth;
      return this.classList.contains("math-fit-content") ? formulaWidth : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("math-fit-content") ? formulaHeight : 0;
    });
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; observerCreations += 1; }
      observe() {}
      disconnect() {}
    });
  });

  afterEach(() => {
    resetFontsReadyForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("fits a wide formula on resize, clamps to the legible minimum scale with overflow scroll, and restores its size without enlarging it", async () => {
    const { container } = render(<DisplayMath><span>long equation</span></DisplayMath>);
    await act(async () => { await document.fonts.ready; });
    flushAnimationFrames();
    const frame = container.querySelector<HTMLElement>(".math-fit")!;
    const stage = container.querySelector<HTMLElement>(".math-fit-stage")!;
    const formula = container.querySelector<HTMLElement>(".math-fit-content")!;
    expect(frame.style.height).toBe("80px");
    expect(frame.dataset.mathOverflow).toBeUndefined();
    expect(formula.style.transform).toContain("scale(1)");

    act(() => { availableWidth = 640; resize(); });
    flushAnimationFrames();
    expect(frame.style.height).toBe("64px");
    expect(frame.dataset.mathOverflow).toBeUndefined();
    expect(formula.style.transform).toContain("scale(0.8)");

    act(() => { availableWidth = 400; resize(); });
    flushAnimationFrames();
    expect(frame.dataset.mathOverflow).toBe("true");
    expect(frame.tabIndex).toBe(0);
    expect(stage.style.width).toBe("576px");
    expect(stage.style.height).toBe("57.6px");
    expect(formula.style.transform).toBe(`scale(${MIN_DISPLAY_MATH_SCALE})`);
    expect(frame.textContent).toBe("long equation");

    act(() => { availableWidth = 1200; resize(); });
    flushAnimationFrames();
    expect(frame.dataset.mathOverflow).toBeUndefined();
    expect(frame.style.height).toBe("80px");
    expect(formula.style.transform).toContain("scale(1)");
  });

  it("recalculates width and occupied height when a streaming formula grows", async () => {
    availableWidth = 400;
    formulaWidth = 200;
    formulaHeight = 40;
    const { container, rerender } = render(<DisplayMath><span>initial equation</span></DisplayMath>);
    await act(async () => { await document.fonts.ready; });
    flushAnimationFrames();
    const frame = container.querySelector<HTMLElement>(".math-fit")!;
    const stage = container.querySelector<HTMLElement>(".math-fit-stage")!;
    expect(frame.style.height).toBe("40px");

    formulaWidth = 500;
    formulaHeight = 100;
    rerender(<DisplayMath><span>mid equation</span></DisplayMath>);
    flushAnimationFrames();
    expect(frame.style.height).toBe("80px");
    expect(frame.dataset.mathOverflow).toBeUndefined();
    expect(container.querySelector<HTMLElement>(".math-fit-content")!.style.transform).toContain("scale(0.8)");

    formulaWidth = 800;
    formulaHeight = 100;
    rerender(<DisplayMath><span>completed equation</span></DisplayMath>);
    flushAnimationFrames();
    expect(frame.dataset.mathOverflow).toBe("true");
    expect(stage.style.width).toBe("576px");
    expect(stage.style.height).toBe("72px");
    expect(container.querySelector<HTMLElement>(".math-fit-content")!.style.transform).toBe(`scale(${MIN_DISPLAY_MATH_SCALE})`);
    expect(frame.textContent).toBe("completed equation");
  });

  it("keeps observation and unchanged tag spacing stable across streaming rerenders", async () => {
    availableWidth = 400;
    formulaWidth = 500;
    formulaHeight = 100;
    const setProperty = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
    const equation = (label: string) => <span className="katex-html">
      <span>{label}</span><span className="tag">(1)</span>
    </span>;
    const { container, rerender } = render(<DisplayMath>{equation("initial")}</DisplayMath>);
    await act(async () => { await document.fonts.ready; });
    flushAnimationFrames();
    const frame = container.querySelector<HTMLElement>(".math-fit")!;
    const stage = container.querySelector<HTMLElement>(".math-fit-stage")!;
    const formula = container.querySelector<HTMLElement>(".math-fit-content")!;
    const tagWrites = () => setProperty.mock.calls.filter(([name]) => name === "--math-tag-width");
    expect(formula.style.getPropertyValue("--math-tag-width")).toBe("40px");

    rerender(<DisplayMath>{equation("stream update")}</DisplayMath>);
    act(() => { resize(); });
    flushAnimationFrames();
    expect(observerCreations).toBe(1);
    expect(tagWrites()).toHaveLength(1);
    expect(formula.style.transform).toContain("scale(0.8)");
    expect(frame.style.height).toBe("80px");
    expect(frame.textContent).toBe("stream update(1)");

    tagWidth = 60;
    formulaWidth = 1000;
    formulaHeight = 100;
    rerender(<DisplayMath>{equation("completed")}</DisplayMath>);
    flushAnimationFrames();
    expect(formula.style.getPropertyValue("--math-tag-width")).toBe("60px");
    expect(tagWrites()).toHaveLength(2);
    expect(frame.dataset.mathOverflow).toBe("true");
    expect(formula.style.transform).toBe(`scale(${MIN_DISPLAY_MATH_SCALE})`);
    expect(stage.style.width).toBe("720px");
    expect(stage.style.height).toBe("72px");
  });

  it("computes identical untagged and tagged geometry with zero post-mutation layout reads", async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    installControlledRaf();

    let frameWidth = 400;
    const baseWidths = new Map<string, number>([
      ["untagged", 800],
      ["narrow-tagged", 200],
      ["crossover-tagged", 360],
      ["wide-tagged", 720],
    ]);
    const heights = new Map<string, number>([
      ["untagged", 80],
      ["narrow-tagged", 80],
      ["crossover-tagged", 88],
      ["wide-tagged", 80],
    ]);
    const tagWidths = new Map<string, number>([
      ["narrow-tagged", 40],
      ["crossover-tagged", 40],
      ["wide-tagged", 40],
    ]);

    let observerCallback: ((entries?: ResizeObserverEntry[]) => void) | undefined;
    let createdObservers = 0;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: (entries?: ResizeObserverEntry[]) => void) {
        observerCallback = callback;
        createdObservers += 1;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    });

    let trackPhase = false;
    let styleMutatedInPass = false;
    let totalReads = 0;
    let postMutationReads = 0;
    const recordRead = () => {
      totalReads += 1;
      if (trackPhase && styleMutatedInPass) postMutationReads += 1;
    };
    const beginPass = () => {
      trackPhase = true;
      styleMutatedInPass = false;
    };
    const endPass = () => {
      trackPhase = false;
      styleMutatedInPass = false;
    };

    const originalSetAttribute = Element.prototype.setAttribute;
    const originalRemoveAttribute = Element.prototype.removeAttribute;
    const setPropertySpy = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
    vi.spyOn(Element.prototype, "setAttribute").mockImplementation(
      function (this: Element, name: string, value: string) {
        if (trackPhase && this.isConnected && name === "style") styleMutatedInPass = true;
        return originalSetAttribute.call(this, name, value);
      },
    );
    vi.spyOn(Element.prototype, "removeAttribute").mockImplementation(
      function (this: Element, name: string) {
        if (trackPhase && this.isConnected && name === "style") styleMutatedInPass = true;
        return originalRemoveAttribute.call(this, name);
      },
    );

    const equationId = (el: HTMLElement): string =>
      el.closest<HTMLElement>("[data-eq]")?.dataset.eq ?? "";

    const currentHtmlWidth = (contentEl: HTMLElement, id: string): number => {
      const base = baseWidths.get(id) ?? 0;
      const hasTag = contentEl.querySelector(".katex-html > .tag") !== null;
      if (!hasTag) return base;
      const appliedTag = parseFloat(contentEl.style.getPropertyValue("--math-tag-width")) || 0;
      return base + 2 * appliedTag;
    };

    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      recordRead();
      return this.classList.contains("math-fit") ? frameWidth : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      recordRead();
      const id = equationId(this);
      if (this.classList.contains("tag")) return tagWidths.get(id) ?? 0;
      if (this.classList.contains("katex-html")) {
        const contentEl = this.closest<HTMLElement>(".math-fit-content")!;
        return currentHtmlWidth(contentEl, id);
      }
      if (this.classList.contains("math-fit-content")) {
        return Math.max(frameWidth, currentHtmlWidth(this, id));
      }
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      recordRead();
      return this.classList.contains("math-fit-content") ? (heights.get(equationId(this)) ?? 0) : 0;
    });

    const renderBatch = (includeCrossover = true) => (
      <div>
        <div data-eq="untagged">
          <DisplayMath><span className="katex-html"><span>a + b</span></span></DisplayMath>
        </div>
        <div data-eq="narrow-tagged">
          <DisplayMath><span className="katex-html"><span>x = 1</span><span className="tag">(1)</span></span></DisplayMath>
        </div>
        {includeCrossover && (
          <div data-eq="crossover-tagged">
            <DisplayMath><span className="katex-html"><span>y = 2</span><span className="tag">(2)</span></span></DisplayMath>
          </div>
        )}
        <div data-eq="wide-tagged">
          <DisplayMath><span className="katex-html"><span>z = 3</span><span className="tag">(3)</span></span></DisplayMath>
        </div>
      </div>
    );

    beginPass();
    const { container, rerender } = render(renderBatch());
    expect(totalReads).toBe(0);
    expect(rafQueue).toHaveLength(1);
    flushAnimationFrames();
    endPass();
    expect(postMutationReads).toBe(0);
    expect(createdObservers).toBe(1);

    beginPass();
    await act(async () => { await document.fonts.ready; });
    flushAnimationFrames();
    endPass();
    expect(postMutationReads).toBe(0);

    const readEquation = (id: string) => {
      const host = container.querySelector<HTMLElement>(`[data-eq="${id}"]`)!;
      const frame = host.querySelector<HTMLElement>(".math-fit")!;
      const stage = host.querySelector<HTMLElement>(".math-fit-stage")!;
      const formula = host.querySelector<HTMLElement>(".math-fit-content")!;
      return {
        scale: Number(frame.dataset.mathScale),
        overflow: frame.dataset.mathOverflow === "true",
        height: frame.style.height,
        stageWidth: stage.style.width,
        stageHeight: stage.style.height,
        transform: formula.style.transform,
        tagWidth: formula.style.getPropertyValue("--math-tag-width"),
        frame,
        formula,
      };
    };

    const untaggedWrites = setPropertySpy.mock.calls.filter(
      ([prop, val]) => prop === "--math-tag-width" && val === "0px",
    );
    expect(untaggedWrites).toHaveLength(0);
    expect(readEquation("untagged")).toMatchObject({
      scale: MIN_DISPLAY_MATH_SCALE,
      overflow: true,
      stageWidth: "576px",
      stageHeight: "57.6px",
      transform: `scale(${MIN_DISPLAY_MATH_SCALE})`,
      tagWidth: "",
    });

    expect(readEquation("narrow-tagged")).toMatchObject({
      scale: 1,
      overflow: false,
      height: "80px",
      transform: "translateX(-50%) scale(1)",
      tagWidth: "40px",
    });

    expect(readEquation("crossover-tagged")).toMatchObject({
      scale: 400 / 440,
      overflow: false,
      height: "80px",
      transform: `translateX(-50%) scale(${400 / 440})`,
      tagWidth: "40px",
    });

    expect(readEquation("wide-tagged")).toMatchObject({
      scale: MIN_DISPLAY_MATH_SCALE,
      overflow: true,
      stageWidth: "576px",
      stageHeight: "57.6px",
      transform: `scale(${MIN_DISPLAY_MATH_SCALE})`,
      tagWidth: "40px",
    });

    baseWidths.set("wide-tagged", 880);
    heights.set("wide-tagged", 100);
    tagWidths.set("wide-tagged", 60);
    beginPass();
    rerender(renderBatch(false));
    flushAnimationFrames();
    endPass();
    expect(postMutationReads).toBe(0);
    expect(readEquation("wide-tagged")).toMatchObject({
      scale: MIN_DISPLAY_MATH_SCALE,
      overflow: true,
      stageWidth: "720px",
      stageHeight: "72px",
      transform: `scale(${MIN_DISPLAY_MATH_SCALE})`,
      tagWidth: "60px",
    });

    frameWidth = 640;
    const entries = ["untagged", "narrow-tagged", "wide-tagged"].map((id) => ({
      target: readEquation(id).frame,
    } as unknown as ResizeObserverEntry));
    beginPass();
    act(() => { observerCallback?.(entries); });
    flushAnimationFrames();
    endPass();
    expect(postMutationReads).toBe(0);
    expect(createdObservers).toBe(1);
    expect(readEquation("untagged")).toMatchObject({ scale: 0.8, overflow: false, height: "64px" });
    expect(readEquation("wide-tagged")).toMatchObject({
      scale: MIN_DISPLAY_MATH_SCALE,
      overflow: true,
      stageWidth: "720px",
      stageHeight: "72px",
      tagWidth: "60px",
    });
  });

  it("never re-invokes document.fonts.ready across remounts once fonts have settled", async () => {
    const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");
    const readyGetter = vi.fn(() => Promise.resolve());
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        status: "loading",
        get ready() {
          return readyGetter();
        },
      },
    });
    try {
      const first = render(
        <div>
          <DisplayMath><span>eq 1</span></DisplayMath>
          <DisplayMath><span>eq 2</span></DisplayMath>
        </div>,
      );
      expect(readyGetter).toHaveBeenCalledTimes(1);
      await act(async () => { await Promise.resolve(); });
      flushAnimationFrames();
      first.unmount();

      const second = render(
        <div>
          <DisplayMath><span>eq 3</span></DisplayMath>
          <DisplayMath><span>eq 4</span></DisplayMath>
        </div>,
      );
      flushAnimationFrames();
      expect(readyGetter).toHaveBeenCalledTimes(1);
      second.unmount();
    } finally {
      if (originalFonts) Object.defineProperty(document, "fonts", originalFonts);
    }
  });
});

describe("markdown-streaming-blocks", () => {
  const mixedMath = mixedMathFixture.replaceAll("\r\n", "\n");

  const formula = String.raw`\[
  \tan\left(\frac{\mathrm{HFOV}}{2}\right)
  =
  \frac{X}{Z}

  \]`;

  function expectIntact(source: string, protectedSource: string) {
    const blocks = parseMathAwareMarkdownBlocks(source);
    expect(blocks.join("")).toBe(source);
    expect(blocks.some((block) => block.includes(protectedSource))).toBe(true);
    return blocks;
  }

  describe("math-aware streaming blocks", () => {
    it("retains inline TeX data beginning with commands and keeps unfinished formulas out of strict rendering grammar", () => {
      const parser = unified().use(remarkParse).use(remarkMath).use(remarkTexMath);
      const inlineCases: Array<[string, string]> = [
        [String.raw`\(\alpha+\beta=\gamma\)`, String.raw`\alpha+\beta=\gamma`],
        [String.raw`\(\nabla\cdot\vec{E}=\frac{\rho}{\varepsilon_0}\)`, String.raw`\nabla\cdot\vec{E}=\frac{\rho}{\varepsilon_0}`],
        [String.raw`\(a\\b\)`, String.raw`a\\b`],
        ["\\(a\n\\alpha\\)", "a\n\\alpha"],
      ];
      for (const [source, value] of inlineCases) {
        const paragraph = parser.parse(source).children[0];
        expect(paragraph.type, `inline TeX: ${source}`).toBe("paragraph");
        if (paragraph.type !== "paragraph") throw new Error(`Expected a paragraph for ${source}`);
        expect(paragraph.children, `inline TeX: ${source}`).toMatchObject([{ type: "inlineMath", value }]);
      }

      const unclosed = String.raw`\[
  a
  =
  b`;
      const boundaries = unified().use(remarkParse).use(remarkMath)
        .use(remarkTexMath, { allowUnclosedFlow: true });
      expect(parser.parse(unclosed).children.some((node) => node.type === "math")).toBe(false);
      expect(boundaries.parse(unclosed).children.map((node) => node.type)).toEqual(["math"]);
    });

    it("parses mixed math containers and every repaired streaming prefix without creating empty tokens", () => {
      expect(parseMathAwareMarkdownBlocks(mixedMath).join("")).toBe(mixedMath);
      for (let end = 1; end <= mixedMath.length; end++) {
        const source = remend(mixedMath.slice(0, end), { htmlTags: false });
        expect(parseMathAwareMarkdownBlocks(source).join(""), `repaired prefix end=${end}`).toBe(source);
      }
    });

    it("merges split TeX formulas and keeps unfinished display-math prefixes intact without carrying state", () => {
      const source = "Before\n\n" + formula + "\n\nAfter";
      expect(parseMarkdownIntoBlocks(source).some((block) => block.includes(formula))).toBe(false);
      const blocks = expectIntact(source, formula);
      expect(blocks[0]).toBe("Before");
      expect(blocks.at(-1)).toBe("After");

      for (let end = 2; end <= formula.length; end++) {
        const partial = formula.slice(0, end);
        expectIntact("Before\n\n" + partial, partial);
      }
      expect(parseMathAwareMarkdownBlocks("Replacement\n\nPlain text")).toEqual(
        parseMarkdownIntoBlocks("Replacement\n\nPlain text"),
      );
    });

    it("keeps math intact with surrounding text and all supported fences", () => {
      const fencedCases = [
        String.raw`\[a
  =
  b\]`,
        "Before\n" + formula,
        String.raw`\(a + b\)`,
        "$$a\n=\nb\n\n$$",
        "$$$\na\n=\nb\n\n$$$",
      ];
      for (const math of fencedCases) {
        expectIntact(math + "\n\nAfter", math);
      }
    });

    it("protects enclosing containers without consuming text outside an unfinished blockquote formula", () => {
      const containers = [
        formula.split("\n").map((line) => "> " + line).join("\n"),
        "- Item\n\n" + formula.split("\n").map((line) => "  " + line).join("\n"),
      ];
      for (const container of containers) {
        expectIntact(container + "\n\nAfter", container);
      }

      const quoted = "> \\[\n> a\n> =\n> b";
      const blocks = expectIntact(quoted + "\n\nOutside\n\nNext", quoted);
      expect(blocks.at(-1)).toBe("Next");
      expect(blocks.some((block) => block.includes(quoted) && block.includes("Outside"))).toBe(false);
    });

    it("preserves default grouping when no math boundary needs repair", () => {
      const passthroughCases = [
        "", "First\n\n## Heading\n\nLast", "Prices: $20 and $30.\n\nNext",
        "```latex\n" + formula + "\n```\n\nAfter",
        formula.split("\n").map((line) => "    " + line).join("\n") + "\n\nAfter",
        "`" + formula + "`\n\nAfter",
        String.raw`\\[a
  =
  b\\]

  After`,
        "$$a$$ trailing prose\n\nAfter",
        "[link][target]\n\nNext\n\n[target]: https://example.com",
        "<div>\n\nOrdinary HTML\n\n</div>\n\nAfter",
      ];
      for (const source of passthroughCases) {
        expect(parseMathAwareMarkdownBlocks(source), `passthrough: ${JSON.stringify(source)}`).toEqual(
          parseMarkdownIntoBlocks(source),
        );
      }
    });

    it("preserves CRLF source bytes rather than comparing normalized offsets", () => {
      const source = "Before\r\n\r\n" + formula.replaceAll("\n", "\r\n") + "\r\n\r\nAfter";
      expect(parseMathAwareMarkdownBlocks(source)).toEqual([source]);
    });
  });
});

describe("markdown-text-math", () => {
  const mixedMath = mixedMathFixture.replaceAll("\r\n", "\n");

  beforeAll(preloadMarkdownText);

  it("retains a rendered TeX formula when an assistant response completes in streaming layout", async () => {
    const source = String.raw`Before

  \[
  \tan\left(\frac{\mathrm{HFOV}}{2}\right)
  =
  \frac{W}{2f_x}

  \]

  After`;
    const { container, rerender } = render(
      <MarkdownText streaming preserveStreamingLayout>{source}</MarkdownText>,
    );
    await waitFor(() => expect(container.querySelector(".katex-display")).toBeInTheDocument(), {
      timeout: 10_000,
    });
    const formula = container.querySelector(".katex-display");
    const tex = container.querySelector("annotation")?.textContent;

    rerender(<MarkdownText preserveStreamingLayout>{source}</MarkdownText>);
    await waitFor(() => expect(container.querySelector(".katex-display")).toBe(formula));
    expect(container.querySelector("annotation")?.textContent).toBe(tex);
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector("h1, h2")).toBeNull();
    expect(container).toHaveTextContent("Before");
    expect(container).toHaveTextContent("After");
  });

  it("renders a mixed math response through streaming prefixes and completion", async () => {
    const { container, rerender } = render(
      <MarkdownText streaming preserveStreamingLayout>{""}</MarkdownText>,
    );
    rerender(<MarkdownText streaming preserveStreamingLayout>{"# Ready"}</MarkdownText>);
    await waitFor(() => expect(container.querySelector("h1")).toHaveTextContent("Ready"), {
      timeout: 10_000,
    });

    const commandInList = String.raw`\[
  x=1
  \]

  - \(\alpha+\beta=\gamma\)`;
    for (let end = 1; end <= commandInList.length; end++) {
      rerender(
        <MarkdownText streaming preserveStreamingLayout>{commandInList.slice(0, end)}</MarkdownText>,
      );
    }
    expect(container.querySelectorAll(".katex")).toHaveLength(2);

    rerender(<MarkdownText streaming preserveStreamingLayout>{mixedMath}</MarkdownText>);
    expect(container.querySelectorAll("h1")).toHaveLength(20);
    expect(container.querySelectorAll(".katex")).toHaveLength(34);
    expect(container.querySelector(".katex-error")).toBeNull();

    rerender(<MarkdownText preserveStreamingLayout>{mixedMath}</MarkdownText>);
    expect(container.querySelectorAll("h1")).toHaveLength(20);
    expect(container.querySelectorAll(".katex")).toHaveLength(34);
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelectorAll("table")).toHaveLength(1);
    expect(container.querySelector("blockquote")).toBeInTheDocument();
  }, 30_000);
});

describe("code-highlighter", () => {
  async function lines(source: string, language: string) {
    const resource = codeHighlight(source, language);
    try { return resource.read(); } catch (pending) {
      if (!(pending instanceof Promise)) throw pending;
      await pending;
      return resource.read();
    }
  }

  describe("shared code highlighting", () => {
    it.each(["", "中文 😀\tconst x = 1;\n", "const a = 1;\r\n\tconst b = '中文';\r\n", "unterminated\r"])("preserves the complete source %j", async (source) => {
      const value = await lines(source, "typescript");
      expect(value.map(line => line.text).join("")).toBe(source);
      expect(value.flatMap(line => line.tokens).map(token => token.content).join("")).toBe(source);
    });

    it("tokenizes the complete large code block without pagination or dropping rows", async () => {
      const source = Array.from({ length: 1200 }, (_, index) => `const value${index} = ${index};`).join("\n");
      const value = await lines(source, "typescript");
      expect(value).toHaveLength(1200);
      expect(value.flatMap(line => line.tokens).map(token => token.content).join("")).toBe(source);
    });

    it("keeps multiline lexical context and produces the existing keyword/string palette", async () => {
      const value = await lines("/* start\ncomment\n*/\nexport const value = 'yes';", "typescript");
      expect(value[1].tokens.some(token => token.color === "var(--code-comment)" && token.fontStyle === 1)).toBe(true);
      expect(value[3].tokens.some(token => token.color === "var(--code-keyword)" && token.content.trim() === "export")).toBe(true);
      expect(value[3].tokens.some(token => token.color === "var(--code-string)" && token.content === "'yes'")).toBe(true);
    });

    it("retains INI configuration-file colors", async () => {
      const source = "; comment\n[server]\nhost=localhost\n";
      const value = await lines(source, "ini");
      expect(value.flatMap(line => line.tokens).map(token => token.content).join("")).toBe(source);
      expect(value[0].tokens.some(token => token.color === "var(--code-comment)")).toBe(true);
      expect(value[1].tokens.some(token => token.color === "var(--code-property)")).toBe(true);
    });

    it("keeps an unknown language readable and never turns source into active HTML", async () => {
      const source = "<script>alert('x')</script><img onerror='bad()'>";
      render(<pre data-testid="source"><CodeTokens lines={await lines(source, "unknown-file-format")} /></pre>);
      expect(screen.getByTestId("source").textContent).toBe(source);
      expect(document.querySelector("script, img")).toBeNull();
    });

    it("reuses source revisions but does not return stale text after an edit", async () => {
      const source = "export const value = 1;";
      expect(codeHighlight(source, "typescript")).toBe(codeHighlight(source, "typescript"));
      const changed = await lines(source.replace("1", "2"), "typescript");
      expect(changed.flatMap(line => line.tokens).map(token => token.content).join("")).toBe("export const value = 2;");
    });
  });
});

describe("diff-syntax-highlight", () => {
  const patch = (name: string, content: string, start = 20) => `--- a/${name}\n+++ b/${name}\n@@ -0,0 +${start},1 @@\n+${content}\n`;

  describe("file diff render metadata", () => {
    it("preserves coordinates, language mappings, cache reuse, and entry-budget eviction", () => {
      const text = "--- a/fixture.ts\n+++ b/fixture.ts\n@@ -4,3 +4,3 @@\n export function run() {\n-  return oldValue;\n+  return newValue;\n \n";
      const file = getDiffMetadata(text, "typescript");
      expect(file.hunks).toHaveLength(1);
      expect(file.hunks[0]).toMatchObject({ deletionStart: 4, additionStart: 4, deletionCount: 3, additionCount: 3, unifiedLineCount: 4 });
      expect(file.deletionLines).toEqual(["export function run() {\n", "  return oldValue;\n", "\n"]);
      expect(file.additionLines).toEqual(["export function run() {\n", "  return newValue;\n", "\n"]);
      expect(getDiffMetadata(text, "typescript")).toBe(file);
      expect(getDiffMetadata(text.replace("newValue", "changedValue"), "typescript").cacheKey).not.toBe(file.cacheKey);
      expect(getDiffMetadata(text, "javascript").cacheKey).not.toBe(file.cacheKey);

      for (const [language, expected] of [["markup", "html"], ["docker", "dockerfile"], ["ini", "ini"], ["lock", "text"]] as const) {
        const mapped = getDiffMetadata(patch("fixture", "<span>中文 & text</span>"), language);
        expect(mapped.lang, language).toBe(expected);
        expect(mapped.additionLines, language).toEqual(["<span>中文 & text</span>\n"]);
        expect(mapped.hunks[0], language).toMatchObject({ deletionCount: 0, additionStart: 20, additionCount: 1 });
      }

      const oldText = patch("old.ts", "old revision");
      const old = getDiffMetadata(oldText, "typescript");
      for (let i = 0; i < 16; i++) getDiffMetadata(patch(`revision-${i}.ts`, `const item = ${i};`), "typescript");
      const reloaded = getDiffMetadata(oldText, "typescript");
      expect(reloaded.cacheKey).not.toBe(old.cacheKey);
      expect(reloaded.additionLines).toEqual(old.additionLines);
    });

    it("falls back to horizontally scrollable PlainDiffLines on headerless or multi-file patches instead of crashing", () => {
      const longLine = `const payload = "${"x".repeat(200)}";`;
      const headerless = `@@ -1,2 +1,2 @@\n-const payload = "old";\n+${longLine}\n export const ready = true;\n`;
      const headerlessDiff = parseRenderableFileDiff({ format: "unified", text: headerless });
      const { unmount } = render(
        <PierreFileDiff text={headerless} language="typescript" diff={headerlessDiff} lineLimit={160} />,
      );
      const plain = screen.getByTestId("plain-diff-hunk");
      expect(plain).toHaveClass("max-w-full", "overflow-x-auto");
      expect(plain).toHaveTextContent(longLine);
      expect(screen.queryByTestId("syntax-highlighted-diff-hunk")).not.toBeInTheDocument();
      unmount();

      const multiFile = [
        "--- a/one.ts",
        "+++ b/one.ts",
        "@@ -1 +1 @@",
        "-export const one = 1;",
        "+export const one = 2;",
        "--- a/two.ts",
        "+++ b/two.ts",
        "@@ -1 +1 @@",
        "-export const two = 1;",
        "+export const two = 2;",
      ].join("\n") + "\n";
      const multiFileDiff = parseRenderableFileDiff({ format: "unified", text: multiFile });
      render(<PierreFileDiff text={multiFile} language="typescript" diff={multiFileDiff} lineLimit={160} />);
      const multiPlain = screen.getByTestId("plain-diff-hunk");
      expect(multiPlain).toHaveClass("max-w-full", "overflow-x-auto");
      expect(multiPlain).toHaveTextContent("export const one = 2;");
      expect(multiPlain).toHaveTextContent("export const two = 2;");
      cleanup();

      render(<PlainDiffLines diff={headerlessDiff} lineLimit={160} />);
      const plainLines = screen.getByTestId("plain-diff-hunk");
      expect(plainLines).toHaveClass("plain-diff-hunk", "max-w-full", "overflow-x-auto");
      expect(plainLines.querySelectorAll(".diff-gutter-compact").length).toBeGreaterThan(0);
      expect(plainLines.querySelectorAll(".diff-gutter-old").length).toBeGreaterThan(0);
      expect(plainLines.querySelectorAll(".diff-gutter-new").length).toBeGreaterThan(0);
    });
  });

  describe("file diff render windows", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `+export const item${i} = ${i};`);
    const text = `--- a/fixture.ts\n+++ b/fixture.ts\n@@ -0,0 +1,200 @@\n${lines.join("\n")}\n@@ -500,0 +501,200 @@\n${lines.join("\n")}\n`;
    const diff = parseRenderableFileDiff({ format: "unified", text });

    it("bounds initial disclosure, retains fixed row budgets, covers overscan, and preserves gap geometry", () => {
      const boundedOffsets = diffRowOffsets(diff, 160, 24);
      expect(boundedOffsets).toHaveLength(161);
      expect(boundedOffsets.at(-1)).toBe(160 * 24);
      expect(diffRenderWindow(diff, boundedOffsets, 0, 900, 24)).toEqual({ startingLine: 0, totalLines: 160, bufferBefore: 0, bufferAfter: 0 });

      const offsets = diffRowOffsets(diff, 400, 24);
      expect(diffRenderWindow(diff, offsets, -900, 1800, 24)).toEqual(diffRenderWindow(diff, offsets, -300, 2400, 24));

      expect(offsets.at(-1)).toBe(400 * 24 + DIFF_GAP_HEIGHT);
      const first = diffRenderWindow(diff, offsets, 0, 3840, 24);
      expect(first).toEqual({ startingLine: 0, totalLines: 200, bufferBefore: 0, bufferAfter: 200 * 24 + DIFF_GAP_HEIGHT });
      const second = diffRenderWindow(diff, offsets, 4827, 6000, 24);
      expect(second.startingLine).toBe(200);
      expect(second.bufferBefore).toBe(200 * 24);
      expect(second.totalLines * 24 + DIFF_GAP_HEIGHT + second.bufferBefore + second.bufferAfter).toBe(offsets.at(-1));
      const tail = diffRenderWindow(diff, offsets, 30000, 32000, 24);
      expect(tail.startingLine + tail.totalLines).toBe(400);
      expect(tail.bufferAfter).toBe(0);

      for (const lineHeight of [21.1875, 23.59375, 26]) {
        const sizedOffsets = diffRowOffsets(diff, 400, lineHeight);
        const height = sizedOffsets.at(-1)!;
        for (const viewportHeight of [240, 390, 844, 1050]) {
          for (let y = 0; y < height; y += lineHeight * 10) {
            const top = y - viewportHeight;
            const bottom = y + viewportHeight * 2;
            const window = diffRenderWindow(diff, sizedOffsets, top, bottom, lineHeight);
            expect(window.bufferBefore).toBeLessThanOrEqual(Math.max(0, top));
            expect(height - window.bufferAfter).toBeGreaterThanOrEqual(Math.min(height, bottom));
          }
        }
      }
    });
  });

  it("batches diff geometry before DOM writes and cancels an unmounted diff", () => {
    const frames: FrameRequestCallback[] = [];
    const cancel = vi.fn();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal("cancelAnimationFrame", cancel);
    const calls: string[] = [];
    const first = () => { calls.push("read first"); return () => { calls.push("write first"); }; };
    const second = () => { calls.push("read second"); return () => { calls.push("write second"); }; };
    const unmounted = vi.fn();
    try {
      scheduleDiffRender(first);
      scheduleDiffRender(second);
      scheduleDiffRender(first);
      scheduleDiffRender(unmounted);
      cancelDiffRender(unmounted);
      expect(frames).toHaveLength(1);
      frames[0](0);
      expect(calls).toEqual(["read first", "read second", "write first", "write second"]);
      expect(unmounted).not.toHaveBeenCalled();
      scheduleDiffRender(first);
      cancelDiffRender(first);
      expect(cancel).toHaveBeenCalledWith(2);
    } finally {
      cancelDiffRender(first);
      cancelDiffRender(second);
      cancelDiffRender(unmounted);
      vi.unstubAllGlobals();
    }
  });
});

describe("viewport-code-rows", () => {
  let notify: (entries: IntersectionObserverEntry[]) => void;
  const disconnect = vi.fn();
  const observe = vi.fn();
  function showChunks(indices: number[]) {
    const entries = [...document.querySelectorAll<HTMLElement>("[data-code-chunk]")]
      .map((target): IntersectionObserverEntry => {
        const isIntersecting = indices.includes(Number(target.dataset.codeChunk));
        const rect = target.getBoundingClientRect();
        return { target, isIntersecting, time: 0, boundingClientRect: rect,
          intersectionRect: rect, intersectionRatio: isIntersecting ? 1 : 0, rootBounds: null };
      });
    act(() => notify(entries));
  }
  function sourceText() {
    return [...document.querySelectorAll("[data-highlighted]")].map(node => node.textContent).join("");
  }
  function preview(code: string) {
    return <div data-file-preview-scroll><ViewportCodeRows lines={codeHighlight(code, "markup").read()} /></div>;
  }

  describe("viewport code highlighting", () => {
    beforeEach(() => {
      vi.stubGlobal("IntersectionObserver", class implements IntersectionObserver {
        readonly root = null;
        readonly rootMargin = "0px";
        readonly thresholds = [0];
        constructor(callback: IntersectionObserverCallback) { notify = entries => callback(entries, this); }
        observe = observe;
        disconnect = disconnect;
        unobserve = vi.fn();
        takeRecords = () => [];
      });
      observe.mockClear();
      disconnect.mockClear();
    });
    afterEach(() => {
      act(() => document.getSelection()?.removeAllRanges());
      vi.unstubAllGlobals();
    });

    it("keeps all text in the DOM while limiting highlighted rows, including a jump to the end", () => {
      const code = Array.from({ length: 602 }, (_, index) => `<p>Line ${index} 😀</p>`).join("\n");
      const { container, unmount } = render(preview(code));
      expect(sourceText()).toBe(code);
      expect(observe).toHaveBeenCalledTimes(16);
      expect(container.querySelectorAll("*").length).toBeLessThan(1000);
      showChunks([15]);
      expect(container.querySelector('[data-code-chunk="0"] [data-highlighted]')).toHaveAttribute("data-highlighted", "false");
      expect(container.querySelector('[data-code-chunk="15"] [data-highlighted]')).toHaveAttribute("data-highlighted", "true");
      expect(sourceText()).toBe(code);
      expect(container.querySelectorAll("*").length).toBeLessThan(1000);
      unmount();
      expect(disconnect).toHaveBeenCalledOnce();
    });

    it("retains multiline syntax context across offscreen chunk boundaries and escapes source", () => {
      const code = "<!--\n" + "comment\n".repeat(79) + "-->\n<script>alert('not executed')</script>\n<img onerror='bad()'>";
      const { container } = render(preview(code));
      showChunks([1]);
      const middle = container.querySelector('[data-code-chunk="1"] [data-highlighted]');
      expect(middle?.querySelector("span[style]" )?.getAttribute("style")).toContain("italic");
      expect(sourceText()).toBe(code);
      showChunks([2]);
      expect(container.querySelector("script, img")).toBeNull();
      expect(sourceText()).toBe(code);
    });

    it("does not replace token nodes underneath an active text selection", () => {
      render(preview("<p>Sample</p>\n".repeat(120)));
      const root = screen.getByTestId("viewport-code-rows");
      const first = root.querySelector('[data-highlighted="true"]')!;
      const range = document.createRange();
      range.selectNodeContents(first);
      const selection = document.getSelection()!;
      act(() => selection.addRange(range));
      showChunks([2]);
      expect(first).toHaveAttribute("data-highlighted", "true");
      expect(selection.toString()).toContain("Sample");
      act(() => { selection.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
      expect(first).toHaveAttribute("data-highlighted", "false");
      expect(root.querySelector('[data-code-chunk="2"] [data-highlighted]')).toHaveAttribute("data-highlighted", "true");
    });

    it("falls back to full readable text when IntersectionObserver is unavailable", () => {
      vi.stubGlobal("IntersectionObserver", undefined);
      const code = "<p>Sample</p>\n".repeat(120);
      render(preview(code));
      expect(sourceText()).toBe(code);
    });
  });
});

describe("web-link", () => {
  const href = "https://example.com/?q=one#two";

  afterEach(() => {
    cleanup();
    fireEvent.pointerMove(document, { pointerType: "mouse" });
  });

  describe("browser-owned web links", () => {
    it("keeps address, anchor attributes, caller styling, and supported link protocols", () => {
      render(<WebLink href={href} className="underline" title="Full title">Example</WebLink>);
      const link = screen.getByRole("link", { name: "Example" });
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noreferrer noopener");
      expect(link).toHaveClass("underline");
      expect(link).toHaveAttribute("title", "Full title");
      cleanup();

      for (const value of [
        "http://127.1:4173/page?q=one#two",
        "/api/media/report.pdf",
        "./notes.html",
      ]) {
        render(<WebLink href={value}>Example</WebLink>);
        const externalLink = screen.getByRole("link", { name: "Example" });
        expect(externalLink, value).toHaveAttribute("href", value);
        expect(externalLink, value).toHaveAttribute("target", "_blank");
        expect(externalLink, value).toHaveAttribute("rel", "noreferrer noopener");
        cleanup();
      }

      for (const value of [
        "mailto:test@example.com",
        "tel:+1234567",
        "#section",
      ]) {
        render(<WebLink href={value} target="_blank" rel="noreferrer noopener">Example</WebLink>);
        const inPlaceLink = screen.getByRole("link", { name: "Example" });
        expect(inPlaceLink, value).toHaveAttribute("href", value);
        expect(inPlaceLink, value).not.toHaveAttribute("target");
        expect(inPlaceLink, value).not.toHaveAttribute("rel");
        cleanup();
      }
    });

    it("leaves pointer, keyboard context menus, and modifier clicks to the browser", () => {
      for (const pointerType of ["mouse", "touch"] as const) {
        render(<WebLink href={href}>Example</WebLink>);
        const link = screen.getByRole("link", { name: "Example" });
        fireEvent.pointerDown(link, { pointerType, button: 2 });
        expect(fireEvent.contextMenu(link), pointerType).toBe(true);
        cleanup();
      }

      for (const event of [{ key: "ContextMenu" }, { key: "F10", shiftKey: true }]) {
        render(<WebLink href={href}>Example</WebLink>);
        const link = screen.getByRole("link", { name: "Example" });
        link.focus();
        expect(fireEvent.keyDown(link, event), event.key).toBe(true);
        expect(link, event.key).toHaveFocus();
        cleanup();
      }

      for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
        render(<WebLink href={href}>Example</WebLink>);
        expect(fireEvent.click(screen.getByRole("link", { name: "Example" }), modifiers), JSON.stringify(modifiers)).toBe(true);
        cleanup();
      }
    });

    it("keeps unsafe or malformed addresses as plain text", () => {
      for (const value of [
        "javascript:alert(1)",
        "data:text/html,hello",
        "file:///etc/passwd",
        "https://user:password@example.com/",
        "https://example.com/\n",
        "https:\\example.com",
        "https://example.com/" + "x".repeat(8192),
      ]) {
        render(<WebLink href={value}>Example</WebLink>);
        expect(screen.getByText("Example"), value.slice(0, 40)).toBeVisible();
        expect(screen.queryByRole("link"), value.slice(0, 40)).not.toBeInTheDocument();
        cleanup();
      }
    });
  });
});

describe("web-search-summary", () => {
  const entrypoints = ["structured event", "trace-only"] as const;

  afterEach(cleanup);

  it.each(entrypoints)("keeps multiline search summaries single-line with full hover details (%s)", async (entrypoint) => {
    const domain = "research-and-development.platform.example.com";
    const query = "nanobot release notes\nweb search activity regression coverage";
    const args = { query: `site:${domain} ${query}` };
    const line = `web_search(${JSON.stringify(args)})`;
    const label = `Searched ${domain}`;
    render(
      <AgentActivityCluster
        messages={[{
          id: "t-multiline-search",
          role: "tool",
          kind: "trace",
          content: line,
          traces: [line],
          ...(entrypoint === "structured event" ? {
            toolEvents: [{
              phase: "end" as const,
              call_id: "call-multiline-search",
              name: "web_search",
              arguments: args,
              result: "No results found.",
            }],
          } : {}),
          createdAt: 1,
        }]}
        isTurnStreaming={false}
        hasBodyBelow={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));

    const activityLine = screen.getByTestId("activity-line");
    const searchLabel = within(activityLine).getByText(label);
    const detail = within(activityLine).getByText(query, { collapseWhitespace: false });
    expect(screen.getAllByTestId("activity-line")).toHaveLength(1);
    expect(searchLabel.parentElement).toHaveClass("flex-1", "overflow-hidden", "whitespace-nowrap");
    expect(detail).toHaveClass("min-w-0", "shrink", "truncate");
    expect(detail).not.toHaveClass("whitespace-pre-line");
    expect(detail.textContent).toBe(query);
    expect(searchLabel).toHaveClass("truncate");

    for (const text of [searchLabel, detail]) {
      Object.defineProperties(text, {
        scrollWidth: { value: 480 },
        clientWidth: { value: 120 },
      });
    }
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).hover(activityLine);
    const tooltip = await screen.findByRole("tooltip", {}, { timeout: 3000 });
    expect(tooltip.textContent).toBe(`${label}\n${query}`);
    expect(tooltip.closest(".whitespace-pre-wrap")).toBeInTheDocument();
  });

  it.each(entrypoints)("does not reserve query width before a hosted search query arrives (%s)", (entrypoint) => {
    render(
      <AgentActivityCluster
        messages={[{
          id: "t-search-start",
          role: "tool",
          kind: "trace",
          content: "web_search()",
          traces: ["web_search()"],
          ...(entrypoint === "structured event" ? {
            toolEvents: [{ phase: "start" as const, call_id: "call-search-start", name: "web_search", arguments: {} }],
          } : {}),
          createdAt: 1,
        }]}
        isTurnStreaming
        hasBodyBelow={false}
      />,
    );
    const activityLine = screen.getByTestId("activity-line");
    const label = within(activityLine).getByText("Searching web").parentElement!;
    expect(label).toHaveClass("flex-1");
  });
});
