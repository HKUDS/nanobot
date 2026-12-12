import { StrictMode, useRef } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SidebarSelectionHighlight } from "@/components/SidebarSelectionHighlight";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Harness({
  activeId,
  targetByRef,
  tick = 0,
}: {
  activeId: string | null;
  targetByRef: boolean;
  tick?: number;
}) {
  const target = useRef<HTMLButtonElement>(null);
  return <SidebarSelectionHighlight activeId={activeId} scope="test" data-testid="highlight-container"
    data-tick={tick}
    targetRef={targetByRef ? target : undefined}
    targetSelector={targetByRef ? undefined : "[aria-current=page]"}>
    <button ref={activeId === "first" ? target : undefined} aria-current={activeId === "first" ? "page" : undefined}>First</button>
    <button ref={activeId === "second" ? target : undefined} aria-current={activeId === "second" ? "page" : undefined}>Second</button>
  </SidebarSelectionHighlight>;
}

describe("sidebar selection highlight geometry", () => {
  it.each([true, false])("updates the animated width as its target resizes (target by ref: %s)", (targetByRef) => {
    let width = 272.25;
    let frameId = 0;
    const frames = new Map<number, FrameRequestCallback>();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    const paint = () => act(() => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(performance.now()));
    });
    const resizes: Array<() => void> = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resizes.push(callback); }
      observe() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const container = this.dataset.testid === "highlight-container";
      const second = this.textContent === "Second";
      const inset = container ? 0 : second ? 24 : 8;
      const x = 100.5 + inset;
      const y = container ? 20.5 : second ? 100.5 : 60.5;
      const w = container ? width : width - inset - 8;
      return { x, y, left: x, top: y, right: x + w, bottom: y + 32, width: w, height: 32, toJSON() {} };
    });
    const { rerender } = render(<Harness activeId="first" targetByRef={targetByRef} />);
    const highlight = screen.getByTestId("test-selection-highlight");
    expect(highlight).toHaveStyle({ left: "0px", top: "0px", width: "256.25px", height: "32px", transform: "translate3d(8px, 40px, 0)" });
    paint();

    // After initial placement, every observer update changes the animation's
    // destination rather than waiting for a pointer-up or resize-end event.
    rerender(<Harness activeId="first" targetByRef={targetByRef} />);
    width = 300;
    act(() => resizes.at(-1)?.());
    width = 420;
    act(() => resizes.at(-1)?.());
    expect(frames.size).toBe(1);
    expect(highlight).toHaveStyle({ width: "256.25px" });
    paint();
    expect(highlight).toHaveStyle({ width: "404px" });
    expect(highlight.style.transitionProperty).not.toBe("none");
    width = 320;
    act(() => resizes.at(-1)?.());
    paint();
    expect(highlight).toHaveStyle({ width: "304px" });
    expect(highlight.style.transitionProperty).not.toBe("none");
    rerender(<Harness activeId="second" targetByRef={targetByRef} />);
    paint();
    expect(highlight).toHaveStyle({ width: "288px", transform: "translate3d(24px, 80px, 0)" });
    expect(highlight.style.transitionProperty).not.toBe("none");
    act(() => resizes.at(-1)?.());
    expect(frames.size).toBe(1);
    rerender(<Harness activeId={null} targetByRef={targetByRef} />);
    expect(frames.size).toBe(0);
    expect(highlight).toHaveStyle({ opacity: "0" });
  });

  it.each([true, false])("reuses ResizeObserver and window resize listener across unrelated rerenders and target switches (target by ref: %s)", (targetByRef) => {
    let firstTop = 60.5;
    let width = 264;
    let frameId = 0;
    const frames = new Map<number, FrameRequestCallback>();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    const paint = () => act(() => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(performance.now()));
    });

    let observerCreations = 0;
    const observe = vi.fn();
    const unobserve = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(public callback: () => void) { observerCreations += 1; }
      observe = observe;
      unobserve = unobserve;
      disconnect = disconnect;
    });

    const originalAdd = window.addEventListener.bind(window);
    const originalRemove = window.removeEventListener.bind(window);
    let resizeAddCalls = 0;
    let resizeRemoveCalls = 0;
    vi.spyOn(window, "addEventListener").mockImplementation(((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === "resize") resizeAddCalls += 1;
      originalAdd(type, listener, options);
    }) as typeof window.addEventListener);
    vi.spyOn(window, "removeEventListener").mockImplementation(((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      if (type === "resize") resizeRemoveCalls += 1;
      originalRemove(type, listener, options);
    }) as typeof window.removeEventListener);

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const container = this.dataset.testid === "highlight-container";
      const second = this.textContent === "Second";
      const x = container ? 100.5 : second ? 124.5 : 108.5;
      const y = container ? 20.5 : second ? 100.5 : firstTop;
      const w = container ? (width ? width + 16 : 0) : width;
      return { x, y, left: x, top: y, right: x + w, bottom: y + 32, width: w, height: width ? 32 : 0, toJSON() {} };
    });

    const { rerender, unmount } = render(<Harness activeId="first" targetByRef={targetByRef} tick={0} />);
    const highlight = screen.getByTestId("test-selection-highlight");
    expect(highlight.style.transitionProperty).toBe("none");
    expect(highlight).toHaveStyle({ transform: "translate3d(8px, 40px, 0)", opacity: "1" });

    // Pre-paint sibling layout adjustment keeps transition suppressed until the first frame paints.
    firstTop = 68.5;
    rerender(<Harness activeId="first" targetByRef={targetByRef} tick={1} />);
    expect(highlight.style.transitionProperty).toBe("none");
    expect(highlight).toHaveStyle({ transform: "translate3d(8px, 48px, 0)" });
    paint();
    expect(highlight.style.transitionProperty).not.toBe("none");

    cancelFrame.mockClear();
    // 50 unrelated parent rerenders (25 batched in one frame + 25 across frames) must not recreate observers.
    for (let tick = 2; tick <= 26; tick += 1) {
      rerender(<Harness activeId="first" targetByRef={targetByRef} tick={tick} />);
    }
    expect(frames.size).toBe(1);
    expect(cancelFrame).not.toHaveBeenCalled();
    // Even with the exact same (container, target) DOM nodes, a sibling offset shift is picked up on paint.
    firstTop = 76.5;
    paint();
    expect(highlight).toHaveStyle({ transform: "translate3d(8px, 56px, 0)" });

    for (let tick = 27; tick <= 51; tick += 1) {
      rerender(<Harness activeId="first" targetByRef={targetByRef} tick={tick} />);
      paint();
    }

    expect(observerCreations).toBe(1);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(unobserve).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
    expect(resizeAddCalls).toBe(1);
    expect(resizeRemoveCalls).toBe(0);

    // Switching targets reuses the single ResizeObserver and window resize subscription.
    const firstButton = screen.getByRole("button", { name: "First" });
    const secondButton = screen.getByRole("button", { name: "Second" });
    rerender(<Harness activeId="second" targetByRef={targetByRef} tick={52} />);
    paint();
    expect(observerCreations).toBe(1);
    expect(unobserve).toHaveBeenCalledWith(firstButton);
    expect(observe).toHaveBeenLastCalledWith(secondButton);
    expect(resizeAddCalls).toBe(1);
    expect(resizeRemoveCalls).toBe(0);
    expect(highlight).toHaveStyle({ transform: "translate3d(24px, 80px, 0)" });

    // Hiding detaches active observations; re-showing reuses the same observer and suppresses transition once.
    rerender(<Harness activeId={null} targetByRef={targetByRef} tick={53} />);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(resizeRemoveCalls).toBe(1);
    expect(highlight).toHaveStyle({ opacity: "0" });

    rerender(<Harness activeId="second" targetByRef={targetByRef} tick={54} />);
    expect(observerCreations).toBe(1);
    expect(highlight.style.transitionProperty).toBe("none");
    paint();
    expect(highlight.style.transitionProperty).not.toBe("none");

    // Zero-size target (e.g. responsive hidden sidebar) hides until a window resize reveals it.
    width = 0;
    act(() => { window.dispatchEvent(new Event("resize")); });
    paint();
    expect(highlight).toHaveStyle({ opacity: "0" });
    width = 264;
    act(() => { window.dispatchEvent(new Event("resize")); });
    paint();
    expect(highlight).toHaveStyle({ opacity: "1", transform: "translate3d(24px, 80px, 0)" });
    expect(highlight.style.transitionProperty).toBe("none");
    paint();
    expect(highlight.style.transitionProperty).not.toBe("none");

    unmount();
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(resizeRemoveCalls).toBe(2);

    // StrictMode mount-unmount-remount cycle re-establishes tracking cleanly.
    const strict = render(<StrictMode><Harness activeId="first" targetByRef={targetByRef} /></StrictMode>);
    expect(screen.getByTestId("test-selection-highlight")).toHaveStyle({ opacity: "1", transform: "translate3d(8px, 56px, 0)" });
    strict.unmount();
  });
});
