import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Scrollbar } from "@/components/ui/scrollbar";

function controlFrames() {
  let nextId = 1;
  const frames = new Map<number, FrameRequestCallback>();
  const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextId++;
    frames.set(id, cb);
    return id;
  });
  const caf = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  return {
    raf,
    caf,
    pendingCount: () => frames.size,
    flush: () => {
      act(() => {
        for (const id of [...frames.keys()]) {
          const cb = frames.get(id);
          if (!cb) continue;
          frames.delete(id);
          cb(performance.now());
        }
      });
    },
  };
}

function stubResizeObserver() {
  const callbacks: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
  class MockResizeObserver implements ResizeObserver {
    private record: { callback: ResizeObserverCallback; targets: Set<Element> };
    constructor(callback: ResizeObserverCallback) {
      this.record = { callback, targets: new Set() };
      callbacks.push(this.record);
    }
    observe(target: Element) { this.record.targets.add(target); }
    unobserve(target: Element) { this.record.targets.delete(target); }
    disconnect() { this.record.targets.clear(); }
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  return {
    trigger: (target: Element) => {
      act(() => {
        for (const record of callbacks) {
          if (record.targets.has(target)) {
            const entry = { target, contentRect: { width: 400, height: 200 } } as unknown as ResizeObserverEntry;
            record.callback([entry], {} as ResizeObserver);
          }
        }
      });
    },
  };
}

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("dir");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Scrollbar", () => {
  it("batches all DOM reads before all DOM writes across multiple scrollbars in a single rAF", () => {
    const frames = controlFrames();
    stubResizeObserver();

    const { container } = render(
      <div>
        {[0, 1, 2].map((index) => (
          <div key={index} data-testid={`wrap-${index}`}>
            <pre data-testid={`scroller-${index}`}>wide content</pre>
            <Scrollbar horizontal />
          </div>
        ))}
      </div>,
    );

    const log: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const wrap = container.querySelector<HTMLElement>(`[data-testid="wrap-${index}"]`)!;
      const scroller = container.querySelector<HTMLElement>(`[data-testid="scroller-${index}"]`)!;
      const rail = wrap.querySelector<HTMLDivElement>('[data-scrollbar="x"]')!;
      const thumb = rail.firstElementChild as HTMLDivElement;

      Object.defineProperty(wrap, "clientWidth", { configurable: true, value: 408 });
      Object.defineProperty(scroller, "clientWidth", {
        configurable: true,
        get: () => { log.push(`read:${index}:clientWidth`); return 400; },
      });
      Object.defineProperty(scroller, "scrollWidth", {
        configurable: true,
        get: () => { log.push(`read:${index}:scrollWidth`); return 1200; },
      });
      Object.defineProperty(scroller, "scrollLeft", {
        configurable: true,
        writable: true,
        value: 200,
      });
      const hiddenDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "hidden")!;
      Object.defineProperty(rail, "hidden", {
        configurable: true,
        get: () => hiddenDescriptor.get!.call(rail),
        set: (value: boolean) => {
          log.push(`write:${index}:hidden:${value}`);
          hiddenDescriptor.set!.call(rail, value);
        },
      });
      vi.spyOn(thumb.style, "width", "set").mockImplementation((value) => {
        log.push(`write:${index}:width:${value}`);
        thumb.style.setProperty("width", value);
      });
      vi.spyOn(thumb.style, "transform", "set").mockImplementation((value) => {
        log.push(`write:${index}:transform:${value}`);
        thumb.style.setProperty("transform", value);
      });
    }

    // All three mounted scrollbars share one scheduled animation frame.
    expect(frames.pendingCount()).toBe(1);
    frames.flush();

    const firstWriteIndex = log.findIndex((entry) => entry.startsWith("write:"));
    expect(firstWriteIndex).toBeGreaterThan(0);
    // Zero reads occur after the first write.
    expect(log.slice(firstWriteIndex).some((entry) => entry.startsWith("read:"))).toBe(false);

    for (let index = 0; index < 3; index += 1) {
      const rail = container.querySelectorAll<HTMLDivElement>('[data-scrollbar="x"]')[index];
      const thumb = rail.firstElementChild as HTMLDivElement;
      expect(rail.hidden).toBe(false);
      expect(thumb.style.getPropertyValue("width")).not.toBe("");
      expect(thumb.style.getPropertyValue("transform")).toMatch(/^translateX\(/);
    }
  });

  it("caches RTL direction without calling getComputedStyle on measure and responds to dir changes", async () => {
    const frames = controlFrames();
    const ro = stubResizeObserver();
    document.documentElement.dir = "ltr";
    const getComputedStyleSpy = vi.spyOn(window, "getComputedStyle");

    const { container } = render(
      <div data-testid="wrap">
        <pre data-testid="scroller">wide content</pre>
        <Scrollbar horizontal />
      </div>,
    );

    const wrap = container.querySelector<HTMLElement>('[data-testid="wrap"]')!;
    const scroller = container.querySelector<HTMLElement>('[data-testid="scroller"]')!;
    const rail = wrap.querySelector<HTMLDivElement>('[data-scrollbar="x"]')!;
    const thumb = rail.firstElementChild as HTMLDivElement;

    Object.defineProperty(wrap, "clientWidth", { configurable: true, value: 408 });
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 400 });
    Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 800 });
    Object.defineProperty(scroller, "scrollLeft", { configurable: true, writable: true, value: 200 });

    getComputedStyleSpy.mockClear();
    frames.flush();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
    expect(thumb.style.transform).toBe("translateX(100px)");

    // Switch document to RTL with negative scrollLeft (standard RTL scroll coordinate).
    scroller.scrollLeft = -200;
    document.documentElement.dir = "rtl";
    // Allow MutationObserver to fire and enqueue a batched measure.
    await waitFor(() => expect(frames.pendingCount()).toBe(1));
    frames.flush();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
    expect(thumb.style.transform).toBe("translateX(-100px)");

    // Subsequent ResizeObserver ticks also avoid getComputedStyle.
    ro.trigger(scroller);
    frames.flush();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
  });

  it("shrinks inside track cleanly across two batched frames when a filtered list collapses", () => {
    const frames = controlFrames();
    const ro = stubResizeObserver();

    const { container } = render(
      <div data-testid="list" style={{ paddingTop: "4px", paddingBottom: "4px", paddingInlineEnd: "4px" }}>
        <Scrollbar />
        <div>item</div>
      </div>,
    );

    const list = container.querySelector<HTMLElement>('[data-testid="list"]')!;
    const rail = list.querySelector<HTMLDivElement>('[data-scrollbar="y"]')!;
    let clientHeight = 200;
    let scrollHeight = 600;
    Object.defineProperty(list, "clientWidth", { configurable: true, value: 240 });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => clientHeight });
    Object.defineProperty(list, "scrollHeight", {
      configurable: true,
      // Simulate the rail's inline height keeping scrollHeight inflated until shrunk.
      get: () => Math.max(scrollHeight, (Number.parseFloat(rail.style.height) || 0) + 12),
    });
    Object.defineProperty(list, "scrollTop", { configurable: true, writable: true, value: 0 });

    frames.flush();
    expect(rail.hidden).toBe(false);
    expect(rail.style.height).toBe("184px");

    // Filter down to a single short item: clientHeight shrinks to 48px, content is 48px.
    clientHeight = 48;
    scrollHeight = 48;
    ro.trigger(list);
    // Frame 1 shrinks rail height to 32px and queues one follow-up re-check without sync reflow.
    frames.flush();
    expect(rail.style.height).toBe("32px");
    expect(frames.pendingCount()).toBe(1);

    // Frame 2 reads post-shrink scrollHeight (48px === clientHeight) and hides the rail.
    frames.flush();
    expect(rail.hidden).toBe(true);
  });

  it("coalesces scroll thumb updates into the shared rAF instead of mutating style during scroll dispatch", () => {
    const frames = controlFrames();
    stubResizeObserver();

    const { container } = render(
      <div data-testid="wrap">
        <pre data-testid="scroller">wide content</pre>
        <Scrollbar horizontal />
      </div>,
    );

    const wrap = container.querySelector<HTMLElement>('[data-testid="wrap"]')!;
    const scroller = container.querySelector<HTMLElement>('[data-testid="scroller"]')!;
    const rail = wrap.querySelector<HTMLDivElement>('[data-scrollbar="x"]')!;
    const thumb = rail.firstElementChild as HTMLDivElement;

    Object.defineProperty(wrap, "clientWidth", { configurable: true, value: 408 });
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 400 });
    Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 800 });
    Object.defineProperty(scroller, "scrollLeft", { configurable: true, writable: true, value: 0 });

    frames.flush();
    expect(thumb.style.transform).toBe("translateX(0px)");

    scroller.scrollLeft = 100;
    scroller.dispatchEvent(new Event("scroll"));
    scroller.scrollLeft = 300;
    scroller.dispatchEvent(new Event("scroll"));
    // No synchronous style mutation during scroll event dispatch.
    expect(thumb.style.transform).toBe("translateX(0px)");
    expect(rail.hasAttribute("data-scrolling")).toBe(false);

    frames.flush();
    expect(thumb.style.transform).toBe("translateX(150px)");
    expect(rail.hasAttribute("data-scrolling")).toBe(true);
  });

  it("hides rail when removing children from a fixed-height inside container eliminates overflow", async () => {
    const frames = controlFrames();
    stubResizeObserver();

    const { container, rerender } = render(
      <div data-testid="list" style={{ paddingTop: "4px", paddingBottom: "4px", paddingInlineEnd: "4px" }}>
        <Scrollbar />
        <div>row 1</div>
        <div>row 2</div>
        <div>row 3</div>
      </div>,
    );

    const list = container.querySelector<HTMLElement>('[data-testid="list"]')!;
    const rail = list.querySelector<HTMLDivElement>('[data-scrollbar="y"]')!;
    let scrollHeight = 600;
    Object.defineProperty(list, "clientWidth", { configurable: true, value: 240 });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(list, "scrollTop", { configurable: true, writable: true, value: 0 });

    frames.flush();
    expect(rail.hidden).toBe(false);

    scrollHeight = 160;
    rerender(
      <div data-testid="list" style={{ paddingTop: "4px", paddingBottom: "4px", paddingInlineEnd: "4px" }}>
        <Scrollbar />
        <div>row 1</div>
      </div>,
    );
    await waitFor(() => expect(frames.pendingCount()).toBe(1));
    frames.flush();
    expect(rail.hidden).toBe(true);
  });
});
