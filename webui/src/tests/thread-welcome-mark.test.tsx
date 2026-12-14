import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ThreadWelcomeMark } from "@/components/thread/ThreadWelcomeMark";

interface MockResizeObserverInstance {
  elements: Element[];
  callback: ResizeObserverCallback;
  disconnect: ReturnType<typeof vi.fn>;
}

function stubResizeObserver() {
  const original = globalThis.ResizeObserver;
  const observers: MockResizeObserverInstance[] = [];
  class MockResizeObserver implements MockResizeObserverInstance {
    elements: Element[] = [];
    callback: ResizeObserverCallback;
    disconnect = vi.fn(() => {
      this.elements = [];
    });

    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      observers.push(this);
    }

    observe(element: Element) {
      this.elements.push(element);
    }

    unobserve(element: Element) {
      this.elements = this.elements.filter((candidate) => candidate !== element);
    }
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  return {
    observers,
    trigger: (element?: Element) => {
      act(() => {
        for (const observer of observers) {
          if (!element || observer.elements.includes(element)) {
            observer.callback([], observer as unknown as ResizeObserver);
          }
        }
      });
    },
    restore: () => vi.stubGlobal("ResizeObserver", original),
  };
}

function stubReducedMotion(reduced: boolean) {
  const original = window.matchMedia;
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" ? reduced : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
  return () => {
    window.matchMedia = original;
  };
}

function makeDomRect(left: number, top: number, width = 320, height = 300): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ThreadWelcomeMark bounds caching", () => {
  it("queries getBoundingClientRect once across 200 pointermove events while computing identical CSS variables", () => {
    const restoreMotion = stubReducedMotion(true);
    const resizeObserver = stubResizeObserver();
    try {
      render(
        <div data-testid="ancestor-scroller">
          <ThreadWelcomeMark />
        </div>,
      );

      const mark = screen.getByTestId("thread-welcome-mark");
      const rectSpy = vi
        .spyOn(mark, "getBoundingClientRect")
        .mockReturnValue(makeDomRect(120, 80));

      for (let i = 0; i < 200; i += 1) {
        const clientX = 150 + i * 3;
        const clientY = 95 + i * 2;
        fireEvent.pointerMove(window, { pointerType: "mouse", clientX, clientY });
        expect(mark.style.getPropertyValue("--mark-x")).toBe(`${clientX - 120}px`);
        expect(mark.style.getPropertyValue("--mark-y")).toBe(`${clientY - 80}px`);
        expect(mark.style.getPropertyValue("--mark-active")).toBe("1");
      }

      expect(rectSpy).toHaveBeenCalledTimes(1);
    } finally {
      resizeObserver.restore();
      restoreMotion();
    }
  });

  it("preserves smooth requestAnimationFrame cursor following across 200 pointermoves with a single layout read", () => {
    const restoreMotion = stubReducedMotion(false);
    const resizeObserver = stubResizeObserver();
    const pendingFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      const id = nextFrameId++;
      pendingFrames.set(id, callback);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      pendingFrames.delete(id);
    });
    const flushFrame = (timestamp: number) => {
      const entries = [...pendingFrames.entries()];
      pendingFrames.clear();
      for (const [, callback] of entries) {
        callback(timestamp);
      }
    };

    try {
      render(<ThreadWelcomeMark />);
      const mark = screen.getByTestId("thread-welcome-mark");
      const rectSpy = vi
        .spyOn(mark, "getBoundingClientRect")
        .mockReturnValue(makeDomRect(100, 50));

      // Touch moves are ignored and perform zero layout queries.
      fireEvent.pointerMove(window, { pointerType: "touch", clientX: 250, clientY: 200 });
      expect(rectSpy).toHaveBeenCalledTimes(0);

      // First mouse pointermove snaps immediately.
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 140, clientY: 110 });
      expect(mark.style.getPropertyValue("--mark-x")).toBe("40px");
      expect(mark.style.getPropertyValue("--mark-y")).toBe("60px");
      expect(mark.style.getPropertyValue("--mark-active")).toBe("1");

      // Subsequent 199 pointermoves schedule animation frames without re-querying layout.
      let expectedCurrentX = 40;
      let expectedCurrentY = 60;
      let lastTimestamp: number | null = null;
      for (let i = 1; i < 200; i += 1) {
        const clientX = 140 + i * 2;
        const clientY = 110 + i;
        fireEvent.pointerMove(window, { pointerType: "mouse", clientX, clientY });
        const timestamp = i * 16;
        const elapsed = lastTimestamp === null ? 0 : timestamp - lastTimestamp;
        lastTimestamp = timestamp;
        const targetX = clientX - 100;
        const targetY = clientY - 50;
        const step = 1 - Math.exp(-elapsed / 165);
        expectedCurrentX += (targetX - expectedCurrentX) * step;
        expectedCurrentY += (targetY - expectedCurrentY) * step;
        if (Math.hypot(targetX - expectedCurrentX, targetY - expectedCurrentY) < 0.3) {
          expectedCurrentX = targetX;
          expectedCurrentY = targetY;
          lastTimestamp = null;
        }
        flushFrame(timestamp);
        expect(Number.parseFloat(mark.style.getPropertyValue("--mark-x"))).toBeCloseTo(expectedCurrentX, 8);
        expect(Number.parseFloat(mark.style.getPropertyValue("--mark-y"))).toBeCloseTo(expectedCurrentY, 8);
      }

      // Let the spring settle to the final target (538 - 100 = 438, 309 - 50 = 259).
      for (let frame = 200; frame < 320 && pendingFrames.size > 0; frame += 1) {
        flushFrame(frame * 16);
      }
      expect(mark.style.getPropertyValue("--mark-x")).toBe("438px");
      expect(mark.style.getPropertyValue("--mark-y")).toBe("259px");
      expect(rectSpy).toHaveBeenCalledTimes(1);

      fireEvent(window, new Event("blur"));
      expect(mark.style.getPropertyValue("--mark-active")).toBe("0");
    } finally {
      resizeObserver.restore();
      restoreMotion();
    }
  });

  it("invalidates cached bounds on window resize, ancestor scroll, ResizeObserver, and ancestor transform settle", () => {
    const restoreMotion = stubReducedMotion(true);
    const resizeObserver = stubResizeObserver();
    try {
      const { unmount } = render(
        <div data-testid="workspace-stage">
          <div data-testid="ancestor-scroller">
            <ThreadWelcomeMark />
          </div>
        </div>,
      );

      const stage = screen.getByTestId("workspace-stage");
      const scroller = screen.getByTestId("ancestor-scroller");
      const mark = screen.getByTestId("thread-welcome-mark");
      let currentRect = makeDomRect(100, 80);
      const rectSpy = vi
        .spyOn(mark, "getBoundingClientRect")
        .mockImplementation(() => currentRect);

      // Observe chain includes both mark and ancestor containers.
      expect(resizeObserver.observers[0]?.elements).toEqual(
        expect.arrayContaining([mark, scroller, stage]),
      );

      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 160, clientY: 130 });
      expect(rectSpy).toHaveBeenCalledTimes(1);
      expect(mark.style.getPropertyValue("--mark-x")).toBe("60px");
      expect(mark.style.getPropertyValue("--mark-y")).toBe("50px");

      // Updating geometry without an invalidation signal reuses cached bounds.
      currentRect = makeDomRect(180, 120);
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 210, clientY: 170 });
      expect(rectSpy).toHaveBeenCalledTimes(1);
      expect(mark.style.getPropertyValue("--mark-x")).toBe("110px");
      expect(mark.style.getPropertyValue("--mark-y")).toBe("90px");

      // 1. Window resize invalidates cached bounds.
      fireEvent(window, new Event("resize"));
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 210, clientY: 170 });
      expect(rectSpy).toHaveBeenCalledTimes(2);
      expect(mark.style.getPropertyValue("--mark-x")).toBe("30px");
      expect(mark.style.getPropertyValue("--mark-y")).toBe("50px");

      // 2. Non-bubbling scroll event on an ancestor scroll container invalidates via capture listener.
      currentRect = makeDomRect(180, 45);
      scroller.dispatchEvent(new Event("scroll", { bubbles: false }));
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 210, clientY: 170 });
      expect(rectSpy).toHaveBeenCalledTimes(3);
      expect(mark.style.getPropertyValue("--mark-x")).toBe("30px");
      expect(mark.style.getPropertyValue("--mark-y")).toBe("125px");

      // 3. ResizeObserver callback on ancestor or mark invalidates cached bounds.
      currentRect = makeDomRect(240, 95);
      resizeObserver.trigger(stage);
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 300, clientY: 155 });
      expect(rectSpy).toHaveBeenCalledTimes(4);
      expect(mark.style.getPropertyValue("--mark-x")).toBe("60px");
      expect(mark.style.getPropertyValue("--mark-y")).toBe("60px");

      // Paint-only transitions (such as opacity fade) do not invalidate cached bounds.
      currentRect = makeDomRect(240, 91);
      const opacityTransition = new Event("transitionend", { bubbles: true });
      Object.defineProperty(opacityTransition, "propertyName", { value: "opacity" });
      stage.dispatchEvent(opacityTransition);
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 300, clientY: 155 });
      expect(rectSpy).toHaveBeenCalledTimes(4);

      // 4. Transform transition / animation settle on an ancestor invalidates cached bounds.
      const transformTransition = new Event("transitionend", { bubbles: true });
      Object.defineProperty(transformTransition, "propertyName", { value: "transform" });
      stage.dispatchEvent(transformTransition);
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 300, clientY: 155 });
      expect(rectSpy).toHaveBeenCalledTimes(5);
      expect(mark.style.getPropertyValue("--mark-y")).toBe("64px");

      currentRect = makeDomRect(240, 87);
      stage.dispatchEvent(new Event("animationend", { bubbles: true }));
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 300, clientY: 155 });
      expect(rectSpy).toHaveBeenCalledTimes(6);
      expect(mark.style.getPropertyValue("--mark-y")).toBe("68px");

      const observer = resizeObserver.observers[0]!;
      unmount();
      expect(observer.disconnect).toHaveBeenCalledTimes(1);
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 320, clientY: 180 });
      expect(rectSpy).toHaveBeenCalledTimes(6);
    } finally {
      resizeObserver.restore();
      restoreMotion();
    }
  });

  it("invalidates cached bounds when a sibling mounts or resizes inside a fixed-height ancestor", async () => {
    const restoreMotion = stubReducedMotion(true);
    const resizeObserver = stubResizeObserver();
    try {
      const { rerender } = render(
        <div data-testid="fixed-container">
          <div key="existing" data-testid="existing-sibling" />
          <ThreadWelcomeMark key="mark" />
        </div>,
      );

      const mark = screen.getByTestId("thread-welcome-mark");
      const existingSibling = screen.getByTestId("existing-sibling");
      let currentRect = makeDomRect(100, 80);
      const rectSpy = vi.spyOn(mark, "getBoundingClientRect").mockImplementation(() => currentRect);

      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 150, clientY: 120 });
      expect(rectSpy).toHaveBeenCalledTimes(1);
      expect(mark.style.getPropertyValue("--mark-y")).toBe("40px");

      // Sibling resizes without resizing the fixed-height container.
      currentRect = makeDomRect(100, 110);
      resizeObserver.trigger(existingSibling);
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 150, clientY: 120 });
      expect(rectSpy).toHaveBeenCalledTimes(2);
      expect(mark.style.getPropertyValue("--mark-y")).toBe("10px");

      // A new sibling mounts above the mark inside the fixed-height container.
      currentRect = makeDomRect(100, 140);
      rerender(
        <div data-testid="fixed-container">
          <div key="banner" data-testid="banner-sibling" />
          <div key="existing" data-testid="existing-sibling" />
          <ThreadWelcomeMark key="mark" />
        </div>,
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 150, clientY: 160 });
      expect(rectSpy).toHaveBeenCalledTimes(3);
      expect(mark.style.getPropertyValue("--mark-y")).toBe("20px");

      // Unmounting the sibling unobserves it so detached nodes are not retained.
      const observer = resizeObserver.observers[0]!;
      const bannerNode = screen.getByTestId("banner-sibling");
      expect(observer.elements).toContain(bannerNode);
      rerender(
        <div data-testid="fixed-container">
          <div key="existing" data-testid="existing-sibling" />
          <ThreadWelcomeMark key="mark" />
        </div>,
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(observer.elements).not.toContain(bannerNode);
      expect(observer.elements.every((el) => el.isConnected)).toBe(true);

      // Portals mounted on document.body (e.g. menus/dialogs) are neither observed nor invalidate bounds.
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 150, clientY: 160 });
      expect(rectSpy).toHaveBeenCalledTimes(4);
      const portal = document.body.appendChild(document.createElement("div"));
      try {
        await Promise.resolve();
        expect(observer.elements).not.toContain(portal);
        fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 155, clientY: 165 });
        expect(rectSpy).toHaveBeenCalledTimes(4);
      } finally {
        portal.remove();
      }
    } finally {
      resizeObserver.restore();
      restoreMotion();
    }
  });
});
