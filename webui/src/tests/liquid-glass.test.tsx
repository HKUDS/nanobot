import { render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachLiquidGlass, supportsBackdropRefraction, useLiquidGlass } from "@/lib/liquid-glass";

function stubCanvas2d(onPaint: (image: ImageData) => void) {
  const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
    type: string,
  ) {
    if (type !== "2d") return null;
    let fill = "#000000";
    return {
      get fillStyle() {
        return fill;
      },
      set fillStyle(value: string) {
        if (value === "transparent" || value === "#0000") fill = "rgba(0, 0, 0, 0)";
        else if (value.startsWith("rgb")) fill = value;
        else fill = "#ffffff";
      },
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
      putImageData: onPaint,
    } as unknown as CanvasRenderingContext2D;
  });
  const toDataUrlSpy = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,AA==");
  return () => {
    getContextSpy.mockRestore();
    toDataUrlSpy.mockRestore();
  };
}

function makeSizedBox(width: number, height: number, radius = "16px", cornerShape?: string): HTMLDivElement {
  const el = document.createElement("div");
  Object.defineProperty(el, "offsetWidth", { configurable: true, value: width });
  Object.defineProperty(el, "offsetHeight", { configurable: true, value: height });
  el.style.borderTopLeftRadius = radius;
  el.style.setProperty("--lg-rim-shine", "0.35");
  el.style.setProperty("--lg-edge", "rgb(15 23 42 / 0.12)");
  if (cornerShape) el.style.setProperty("corner-top-left-shape", cornerShape);
  document.body.append(el);
  return el;
}

function deliverBorderBox(target: HTMLElement, callback: ResizeObserverCallback, observer: ResizeObserver) {
  const borderBoxSize = [{ inlineSize: target.offsetWidth, blockSize: target.offsetHeight }];
  callback([{ target, borderBoxSize } as unknown as ResizeObserverEntry], observer);
}

describe("liquid-glass optical attachment", () => {
  let restoreCanvas: () => void;
  let painted: ImageData;
  const originalUA = navigator.userAgent;
  const originalMatchMedia = window.matchMedia;
  const originalRO = globalThis.ResizeObserver;

  beforeEach(() => {
    restoreCanvas = stubCanvas2d(image => { painted = image; });
    vi.useFakeTimers();
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: HTMLElement) { deliverBorderBox(target, this.callback, this as unknown as ResizeObserver); }
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    restoreCanvas();
    vi.useRealTimers();
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: originalUA });
    window.matchMedia = originalMatchMedia;
    globalThis.ResizeObserver = originalRO;
    document.documentElement.classList.remove("dark");
    document.body.innerHTML = "";
  });

  it("paints diagonal and along rims, generates Chromium bezel refraction filters, and cleans up on detach", () => {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 Chrome/139.0.0.0 Safari/537.36",
    });
    expect(supportsBackdropRefraction()).toBe(true);

    const capsule = makeSizedBox(160, 36, "18px", "superellipse(1.5)");
    const detachCapsule = attachLiquidGlass(capsule, { rim: "along", refract: true });

    expect(capsule.hasAttribute("data-lg-rim")).toBe(true);
    expect(capsule.style.getPropertyValue("--lg-rim")).toContain("data:image/png");
    expect(capsule.hasAttribute("data-lg-refract")).toBe(true);
    expect(capsule.style.getPropertyValue("--lg-filter")).toMatch(/^url\("#nb-lg-\d+"\) var\(--lg-finish\)$/);

    const defsFilter = document.querySelector("svg defs filter");
    expect(defsFilter).not.toBeNull();
    expect(defsFilter?.querySelectorAll("feComponentTransfer feFuncA[intercept='0.5']")).toHaveLength(2);
    expect(defsFilter?.querySelectorAll("feDisplacementMap")).toHaveLength(2);

    const panel = makeSizedBox(260, 180, "16px");
    const detachPanel = attachLiquidGlass(panel, { rim: "diagonal", refract: false });
    expect(panel.hasAttribute("data-lg-rim")).toBe(true);
    expect(panel.hasAttribute("data-lg-refract")).toBe(false);
    const alpha = (x: number, y: number) => painted.data[(y * painted.width + x) * 4 + 3];
    // The diagonal light reaches opposite corners; the other pair only gets the dim edge.
    expect(alpha(4, 4)).toBeGreaterThan(alpha(painted.width - 5, 4)!);
    expect(alpha(painted.width - 5, painted.height - 5)).toBe(alpha(4, 4));

    detachCapsule();
    expect(capsule.hasAttribute("data-lg-rim")).toBe(false);
    expect(capsule.hasAttribute("data-lg-refract")).toBe(false);
    expect(capsule.style.getPropertyValue("--lg-rim")).toBe("");
    expect(capsule.style.getPropertyValue("--lg-filter")).toBe("");

    detachPanel();
  });

  it("skips SVG refraction on Safari and oversized surfaces, and uses 9-slice SVG during resize until settled", () => {
    let resizeCallback: ResizeObserverCallback | undefined;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const resize = (target: HTMLElement) => deliverBorderBox(target, resizeCallback!, {} as ResizeObserver);

    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 Version/18.0 Safari/605.1.15",
    });
    expect(supportsBackdropRefraction()).toBe(false);

    const safariBox = makeSizedBox(220, 44, "22px", "squircle");
    const detachSafari = attachLiquidGlass(safariBox, { rim: "along", refract: true });
    resize(safariBox);
    expect(safariBox.hasAttribute("data-lg-rim")).toBe(true);
    expect(safariBox.hasAttribute("data-lg-refract")).toBe(false);
    expect(safariBox.style.getPropertyValue("--lg-rim")).toContain("data:image/png");

    resize(safariBox);
    expect(safariBox.style.getPropertyValue("--lg-rim")).toContain("data:image/png");

    Object.defineProperty(safariBox, "offsetWidth", { configurable: true, value: 320 });
    resize(safariBox);
    expect(safariBox.style.getPropertyValue("--lg-rim")).toContain("data:image/svg+xml,");

    vi.advanceTimersByTime(150);
    expect(safariBox.style.getPropertyValue("--lg-rim")).toContain("data:image/png");
    detachSafari();

    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 Chrome/139.0.0.0 Safari/537.36",
    });
    const hugePanel = makeSizedBox(500, 300, "20px", "square");
    const detachHuge = attachLiquidGlass(hugePanel, { rim: "diagonal", refract: true });
    resize(hugePanel);
    expect(hugePanel.hasAttribute("data-lg-rim")).toBe(true);
    expect(hugePanel.hasAttribute("data-lg-refract")).toBe(false);
    detachHuge();
  });

  it("honors prefers-reduced-transparency and useLiquidGlass enabled flag", () => {
    window.matchMedia = vi.fn().mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }) as unknown as typeof window.matchMedia;

    const el = makeSizedBox(120, 36, "18px");
    const detach = attachLiquidGlass(el, { rim: "along", refract: true });
    expect(el.hasAttribute("data-lg-rim")).toBe(false);
    expect(el.hasAttribute("data-lg-refract")).toBe(false);
    detach();

    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }) as unknown as typeof window.matchMedia;

    function Probe({ enabled }: { enabled: boolean }) {
      const ref = useRef<HTMLDivElement>(null);
      useLiquidGlass(ref, { rim: "diagonal", refract: false, enabled });
      return <div ref={ref} data-testid="probe" />;
    }

    const { getByTestId, rerender, unmount } = render(<Probe enabled={false} />);
    const probe = getByTestId("probe");
    Object.defineProperty(probe, "offsetWidth", { configurable: true, value: 140 });
    Object.defineProperty(probe, "offsetHeight", { configurable: true, value: 80 });
    expect(probe.hasAttribute("data-lg-rim")).toBe(false);

    rerender(<Probe enabled />);
    expect(probe.hasAttribute("data-lg-rim")).toBe(true);

    unmount();
    expect(probe.hasAttribute("data-lg-rim")).toBe(false);
  });

  it("reattaches useLiquidGlass when the ref target remounts while enabled stays true", () => {
    function SwapProbe({ slot }: { slot: "a" | "b" }) {
      const ref = useRef<HTMLDivElement | null>(null);
      const bindRef = (node: HTMLDivElement | null) => {
        if (node) {
          Object.defineProperty(node, "offsetWidth", { configurable: true, value: 120 });
          Object.defineProperty(node, "offsetHeight", { configurable: true, value: 36 });
        }
        ref.current = node;
      };
      useLiquidGlass(ref, { rim: "along", refract: false, enabled: true });
      return slot === "a"
        ? <nav><div ref={bindRef} data-testid="probe" /></nav>
        : <div><div ref={bindRef} data-testid="probe" /></div>;
    }

    const { getByTestId, rerender, unmount } = render(<SwapProbe slot="a" />);
    const first = getByTestId("probe");
    expect(first.hasAttribute("data-lg-rim")).toBe(true);

    rerender(<SwapProbe slot="b" />);
    const second = getByTestId("probe");
    expect(second).not.toBe(first);
    expect(first.hasAttribute("data-lg-rim")).toBe(false);
    expect(second.hasAttribute("data-lg-rim")).toBe(true);

    unmount();
    expect(second.hasAttribute("data-lg-rim")).toBe(false);
  });

  it("assigns monotonic filter ids and removes unreferenced evicted filters past cache capacity", () => {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 Chrome/139.0.0.0 Safari/537.36",
    });

    const cleanups: Array<() => void> = [];
    for (let i = 0; i < 132; i++) {
      const box = makeSizedBox(60 + i, 36, "18px");
      const detach = attachLiquidGlass(box, { rim: "along", refract: true });
      if (i < 4) {
        detach();
      } else {
        cleanups.push(detach);
      }
    }

    const filterIds = Array.from(document.querySelectorAll("svg defs filter")).map((f) => f.id);
    expect(new Set(filterIds).size).toBe(filterIds.length);
    expect(filterIds.length).toBeLessThanOrEqual(128);

    for (const detach of cleanups) detach();
  });
});
