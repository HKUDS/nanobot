import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DisplayMath, MIN_DISPLAY_MATH_SCALE } from "@/components/DisplayMath";
import { resetFontsReadyForTests } from "@/lib/fonts-ready";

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
  // Mount performs zero synchronous layout reads; all 4 blocks share a single rAF batch.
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

  // Untagged wide formula never writes inline --math-tag-width and clamps to the 0.72 floor with overflow scroll.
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

  // Narrow tagged formula (200 + 2*40 = 280 <= 400) stays at scale 1 with --math-tag-width: 40px.
  expect(readEquation("narrow-tagged")).toMatchObject({
    scale: 1,
    overflow: false,
    height: "80px",
    transform: "translateX(-50%) scale(1)",
    tagWidth: "40px",
  });

  // Crossover tagged formula (360 < 400 before tag padding, 360 + 2*40 = 440 > 400 after tag padding)
  // computes exact post-padding scale (400 / 440) and height (88 * 400 / 440 = 80px) in one pass.
  expect(readEquation("crossover-tagged")).toMatchObject({
    scale: 400 / 440,
    overflow: false,
    height: "80px",
    transform: `translateX(-50%) scale(${400 / 440})`,
    tagWidth: "40px",
  });

  // Wide tagged formula (720 + 2*40 = 800) clamps to the 0.72 floor and scrolls horizontally.
  expect(readEquation("wide-tagged")).toMatchObject({
    scale: MIN_DISPLAY_MATH_SCALE,
    overflow: true,
    stageWidth: "576px",
    stageHeight: "57.6px",
    transform: `scale(${MIN_DISPLAY_MATH_SCALE})`,
    tagWidth: "40px",
  });

  // Streaming update grows wide-tagged formula and tag (880 + 2*60 = 1000, height 100 -> 72px at 0.72x)
  // and unmounts crossover-tagged sibling cleanly.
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

  // ResizeObserver batch with ResizeObserverEntry targets updates all equations with 0 post-mutation reads.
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
