import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { usePromptNavigatorTrigger } from "@/components/thread/useThreadPaneLayout";

function Harness({ element }: { element: HTMLElement | null }) {
  const showTrigger = usePromptNavigatorTrigger(element);
  return <div data-testid="trigger-state">{String(showTrigger)}</div>;
}

function mockCoarsePointer(matches: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: query === "(any-pointer: coarse)" ? matches : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

afterEach(() => {
  cleanup();
  document.documentElement.style.fontSize = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("usePromptNavigatorTrigger", () => {
  it("short-circuits layout measurement and ResizeObserver when any-pointer is coarse", () => {
    mockCoarsePointer(true);
    const resizeObserverCtor = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor() { resizeObserverCtor(); }
      observe() {}
      disconnect() {}
    });
    const getComputedStyleSpy = vi.spyOn(window, "getComputedStyle");
    const element = document.createElement("div");
    const rectSpy = vi.spyOn(element, "getBoundingClientRect");

    render(<Harness element={element} />);

    expect(screen.getByTestId("trigger-state")).toHaveTextContent("true");
    expect(rectSpy).not.toHaveBeenCalled();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
    expect(resizeObserverCtor).not.toHaveBeenCalled();
  });

  it("defers desktop width measurement to ResizeObserver and caches root font size across resizes", async () => {
    mockCoarsePointer(false);
    const callbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
      observe() {}
      disconnect() {}
    });
    document.documentElement.style.fontSize = "16px";
    const getComputedStyleSpy = vi.spyOn(window, "getComputedStyle");
    const element = document.createElement("div");
    const rectSpy = vi.spyOn(element, "getBoundingClientRect");

    render(<Harness element={element} />);

    // No synchronous mount layout read or getComputedStyle before ResizeObserver delivers.
    expect(rectSpy).not.toHaveBeenCalled();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("trigger-state")).toHaveTextContent("false");

    const emitWidth = (width: number) => {
      act(() => {
        const entry = { target: element, contentRect: { width, height: 800 } } as unknown as ResizeObserverEntry;
        for (const cb of callbacks) cb([entry], {} as ResizeObserver);
      });
    };

    emitWidth(1100);
    expect(screen.getByTestId("trigger-state")).toHaveTextContent("false");
    expect(getComputedStyleSpy).toHaveBeenCalledTimes(1);

    // Repeated resize ticks reuse the cached remPx without calling getComputedStyle again.
    for (const width of [1040, 980, 944, 900, 1020, 800]) {
      emitWidth(width);
    }
    expect(screen.getByTestId("trigger-state")).toHaveTextContent("true");
    expect(getComputedStyleSpy).toHaveBeenCalledTimes(1);
    expect(rectSpy).not.toHaveBeenCalled();

    // Changing root font size invalidates the cache and re-evaluates threshold.
    emitWidth(1000);
    expect(screen.getByTestId("trigger-state")).toHaveTextContent("false");
    act(() => {
      document.documentElement.style.fontSize = "20px";
    });
    await waitFor(() => expect(screen.getByTestId("trigger-state")).toHaveTextContent("true"));
    expect(getComputedStyleSpy).toHaveBeenCalledTimes(2);
  });
});
