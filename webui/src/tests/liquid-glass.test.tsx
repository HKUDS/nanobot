import type { Rule } from "postcss";
import { render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachLiquidGlass, supportsBackdropRefraction, useLiquidGlass } from "@/lib/liquid-glass";
import { compiledGlobalCss } from "./compiled-global-css";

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

describe("liquid-glass bit-for-bit pixel parity", () => {
  const originalUA = navigator.userAgent;
  const originalDPR = window.devicePixelRatio;
  const originalRO = globalThis.ResizeObserver;

  // Verbatim pre-optimization full-grid reference implementations.
  const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

  const bezelSamples = (() => {
    const samples = new Float32Array(128);
    let max = 0;
    for (let i = 0; i < samples.length; i++) {
      const t = Math.max(0.004, i / (samples.length - 1));
      const surface = (1 - (1 - t) ** 4) ** 0.25;
      const incident = Math.atan((1 - t) ** 3 / surface ** 3);
      const refracted = Math.asin(Math.sin(incident) / 1.5);
      samples[i] = Math.tan(incident - refracted) * (0.6 + surface);
      if (samples[i]! > max) max = samples[i]!;
    }
    if (max > 0) {
      for (let i = 0; i < samples.length; i++) samples[i] = samples[i]! / max;
    }
    return samples;
  })();

  function refSampleBezel(t: number): number {
    const pos = clamp(t, 0, 1) * (bezelSamples.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(lo + 1, bezelSamples.length - 1);
    const a = bezelSamples[lo]!;
    return a + (bezelSamples[hi]! - a) * (pos - lo);
  }

  function refEdgeOf(
    x: number,
    y: number,
    halfWidth: number,
    halfHeight: number,
    radius: number,
    exponent: number,
  ): { distance: number; x: number; y: number } {
    const qx = Math.abs(x) - halfWidth + radius;
    const qy = Math.abs(y) - halfHeight + radius;
    if (qx > 0 && qy > 0) {
      if (exponent === 2 || radius <= 0) {
        const length = Math.hypot(qx, qy);
        return { distance: length - radius, x: qx / length, y: qy / length };
      }
      const most = Math.max(qx, qy);
      const across = qx / most;
      const down = qy / most;
      const level = most * (across ** exponent + down ** exponent) ** (1 / exponent);
      const nx = across ** (exponent - 1);
      const ny = down ** (exponent - 1);
      const length = Math.hypot(nx, ny);
      const slope = length / (level / most) ** (exponent - 1);
      const depth = radius - level;
      const eased = depth > 0 ? slope + ((1 - slope) * depth) / radius : slope;
      return { distance: -Math.min(radius, depth / eased), x: nx / length, y: ny / length };
    }
    if (qx > qy) return { distance: qx - radius, x: 1, y: 0 };
    return { distance: qy - radius, x: 0, y: 1 };
  }

  function referenceAlongRim(
    width: number,
    height: number,
    radius: number,
    exponent: number,
    shine: number,
    density: number,
  ): Uint8ClampedArray {
    const columns = Math.max(1, Math.round(width * density));
    const rows = Math.max(1, Math.round(height * density));
    const data = new Uint8ClampedArray(columns * rows * 4);
    const halfWidth = width / 2;
    const halfHeight = height / 2;
    const corner = clamp(radius, 0, Math.min(halfWidth, halfHeight));
    const half = 0.5 / density;
    const band = 7 + 2 / density;

    for (let row = 0; row < rows; row++) {
      const y = ((row + 0.5) / rows) * height - halfHeight;
      if (halfHeight - Math.abs(y) > band) continue;
      for (let col = 0; col < columns; col++) {
        const x = ((col + 0.5) / columns) * width - halfWidth;
        const at = refEdgeOf(x, y, halfWidth, halfHeight, corner, exponent);
        const depth = -at.distance;
        if (depth < -half || depth > 7) continue;
        const facing = at.y;
        if (facing <= 0) continue;
        const inside = Math.max(0, depth);
        const along = inside / 1.22;
        const line = along < 1 ? 1 - along ** 1.5 : 0;
        const glow = 0.31 * Math.exp(-inside / 2.1) * (1 - inside / 7);
        const alpha = shine * facing ** 3 * Math.max(line, glow) * clamp((depth + half) * density, 0, 1);
        if (alpha <= 0) continue;
        const idx = (row * columns + col) * 4;
        data[idx] = 255;
        data[idx + 1] = 255;
        data[idx + 2] = 255;
        data[idx + 3] = Math.round(255 * alpha);
      }
    }
    return data;
  }

  function referenceBezelMaps(
    width: number,
    height: number,
    radius: number,
    exponent: number,
  ): { across: Uint8ClampedArray; down: Uint8ClampedArray } {
    const depth = Math.min(Math.min(width, height) * 0.34, 28);
    const cols = Math.max(1, Math.round(width));
    const rows = Math.max(1, Math.round(height));
    const across = new Uint8ClampedArray(cols * rows * 4);
    const down = new Uint8ClampedArray(cols * rows * 4);
    const halfW = width / 2;
    const halfH = height / 2;
    const round = clamp(Math.max(radius, depth), 0, Math.min(halfW, halfH));

    for (let row = 0; row < rows; row++) {
      const y = ((row + 0.5) / rows) * height - halfH;
      for (let col = 0; col < cols; col++) {
        const x = ((col + 0.5) / cols) * width - halfW;
        const at = refEdgeOf(x, y, halfW, halfH, radius, exponent);
        const idx = (row * cols + col) * 4;
        const dist = -at.distance;
        if (dist <= 0 || dist >= depth) {
          across[idx] = across[idx + 1] = across[idx + 2] = 128;
          across[idx + 3] = 255;
          down[idx] = down[idx + 1] = down[idx + 2] = 128;
          down[idx + 3] = 255;
          continue;
        }
        const qx = Math.abs(x) - halfW + round;
        const qy = Math.abs(y) - halfH + round;
        let px = 0;
        let py = 0;
        if (qx > 0 && qy > 0) {
          const most = Math.max(qx, qy);
          const tx = exponent === 2 ? qx : (qx / most) ** (exponent - 1);
          const ty = exponent === 2 ? qy : (qy / most) ** (exponent - 1);
          const len = Math.hypot(tx, ty);
          px = (Math.sign(x) * tx) / len;
          py = (Math.sign(y) * ty) / len;
        } else if (qx > qy) {
          px = Math.sign(x);
        } else {
          py = Math.sign(y);
        }
        const amount = refSampleBezel(dist / depth);
        const gx = Math.round((0.5 - 0.5 * px * amount) * 255);
        const gy = Math.round((0.5 - 0.5 * py * amount) * 255);
        across[idx] = across[idx + 1] = across[idx + 2] = gx;
        across[idx + 3] = 255;
        down[idx] = down[idx + 1] = down[idx + 2] = gy;
        down[idx + 3] = 255;
      }
    }
    return { across, down };
  }

  function encodeImageUrl(width: number, height: number, data: Uint8ClampedArray): string {
    // Deterministic FNV-1a + length + boundary byte fingerprint over every single RGBA byte.
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < data.length; i++) {
      const b = data[i]!;
      h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x01000193) >>> 0;
    }
    return `data:image/png;base64,${width}x${height}:${data.length}:${h1.toString(16)}:${h2.toString(16)}`;
  }

  function expectExactBytes(actual: Uint8ClampedArray, expected: Uint8ClampedArray, cols: number, label: string) {
    expect(actual.length, label).toBe(expected.length);
    for (let i = 0; i < expected.length; i++) {
      if (actual[i] !== expected[i]) {
        const px = i >> 2;
        const row = Math.floor(px / cols);
        const col = px % cols;
        throw new Error(`${label} byte mismatch at (${row}, ${col}) ch=${i & 3}: got ${actual[i]}, expected ${expected[i]}`);
      }
    }
  }

  afterEach(() => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: originalUA });
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: originalDPR });
    globalThis.ResizeObserver = originalRO;
    document.body.innerHTML = "";
  });

  it("produces 100% byte-for-byte identical ImageData and dataURLs across odd/even capsules, toolbars, panels, and corner shapes", () => {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 Chrome/139.0.0.0 Safari/537.36",
    });
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: HTMLElement) { deliverBorderBox(target, this.callback, this as unknown as ResizeObserver); }
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const lastCanvasImage = new WeakMap<HTMLCanvasElement, ImageData>();
    const paintedLog: ImageData[] = [];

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
        putImageData: (image: ImageData) => {
          const snapshot = {
            width: image.width,
            height: image.height,
            data: new Uint8ClampedArray(image.data),
          } as ImageData;
          lastCanvasImage.set(this, snapshot);
          paintedLog.push(snapshot);
        },
      } as unknown as CanvasRenderingContext2D;
    });

    const toDataUrlSpy = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      const img = lastCanvasImage.get(this);
      return img ? encodeImageUrl(img.width, img.height, img.data) : "data:image/png;base64,empty";
    });

    try {
      const cases: Array<{
        width: number;
        height: number;
        rawRadius: string;
        expectedRadius: number;
        cornerShape?: string;
        exponent: number;
        dpr: number;
        shine: number;
      }> = [
        // Small capsules (even & odd with half-pixel clamped radius)
        { width: 36, height: 36, rawRadius: "18px", expectedRadius: 18, exponent: 2, dpr: 2, shine: 0.35 },
        { width: 37, height: 37, rawRadius: "999px", expectedRadius: 18.5, cornerShape: "squircle", exponent: 4, dpr: 2, shine: 0.35 },
        // Topbar pills & fractional DPR / Pythagorean boundary seams
        { width: 160, height: 36, rawRadius: "18px", expectedRadius: 18, cornerShape: "superellipse(1.5)", exponent: 2 ** 1.5, dpr: 2, shine: 0.35 },
        { width: 161, height: 37, rawRadius: "18px", expectedRadius: 18, cornerShape: "squircle", exponent: 4, dpr: 1.5, shine: 0.25 },
        { width: 6, height: 36, rawRadius: "3px", expectedRadius: 3, exponent: 2, dpr: 1.5, shine: 0.35 },
        { width: 17, height: 19, rawRadius: "999px", expectedRadius: 8.5, exponent: 2, dpr: 1, shine: 0.35 },
        { width: 23, height: 13, rawRadius: "999px", expectedRadius: 6.5, exponent: 2, dpr: 1, shine: 0.35 },
        { width: 23, height: 19, rawRadius: "999px", expectedRadius: 9.5, exponent: 2, dpr: 1, shine: 0.35 },
        // Wide toolbars (even & odd, circular & squircle)
        { width: 780, height: 56, rawRadius: "28px", expectedRadius: 28, exponent: 2, dpr: 2, shine: 0.35 },
        { width: 781, height: 57, rawRadius: "28px", expectedRadius: 28, cornerShape: "squircle", exponent: 4, dpr: 2, shine: 0.45 },
        // Panels up to 80,000 px refraction ceiling (even, odd, square, round, squircle, high exponent)
        { width: 320, height: 240, rawRadius: "16px", expectedRadius: 16, exponent: 2, dpr: 1, shine: 0.35 },
        { width: 320, height: 240, rawRadius: "16px", expectedRadius: 16, cornerShape: "squircle", exponent: 4, dpr: 2, shine: 0.35 },
        { width: 321, height: 183, rawRadius: "999px", expectedRadius: 91.5, exponent: 2, dpr: 1, shine: 0.35 },
        { width: 321, height: 241, rawRadius: "20px", expectedRadius: 20, cornerShape: "superellipse(3)", exponent: 8, dpr: 1.5, shine: 0.35 },
        { width: 259, height: 183, rawRadius: "20px", expectedRadius: 0, cornerShape: "square", exponent: 2, dpr: 1, shine: 0 },
      ];

      for (const tc of cases) {
        // Clear defs & caches between cases by resetting document.body so each shape computes fresh bitmaps.
        document.body.innerHTML = "";
        paintedLog.length = 0;
        Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: tc.dpr });

        const el = makeSizedBox(tc.width, tc.height, tc.rawRadius, tc.cornerShape);
        el.style.setProperty("--lg-rim-shine", String(tc.shine));
        // Use a unique shine jitter per case if needed? No, rimCache persists across body resets, so vary shine slightly or clear via unique shine:
        const detach = attachLiquidGlass(el, { rim: "along", refract: true });

        const label = `${tc.width}x${tc.height} r=${tc.expectedRadius} e=${tc.exponent.toFixed(2)} dpr=${tc.dpr}`;
        expect(paintedLog.length, `${label} painted count`).toBe(3);

        const [rimImg, acrossImg, downImg] = paintedLog as [ImageData, ImageData, ImageData];
        const density = Math.min(tc.dpr, 2);
        const expectedRim = referenceAlongRim(tc.width, tc.height, tc.expectedRadius, tc.exponent, tc.shine, density);
        const expectedBezel = referenceBezelMaps(tc.width, tc.height, tc.expectedRadius, tc.exponent);

        expectExactBytes(rimImg.data, expectedRim, rimImg.width, `${label} along-rim`);
        expectExactBytes(acrossImg.data, expectedBezel.across, acrossImg.width, `${label} bezel-across`);
        expectExactBytes(downImg.data, expectedBezel.down, downImg.width, `${label} bezel-down`);

        const expectedRimUrl = encodeImageUrl(rimImg.width, rimImg.height, expectedRim);
        const expectedAcrossUrl = encodeImageUrl(acrossImg.width, acrossImg.height, expectedBezel.across);
        const expectedDownUrl = encodeImageUrl(downImg.width, downImg.height, expectedBezel.down);

        expect(el.style.getPropertyValue("--lg-rim"), `${label} --lg-rim url`).toBe(`url("${expectedRimUrl}")`);
        const feImages = Array.from(document.querySelectorAll("svg defs filter feImage"));
        expect(feImages).toHaveLength(2);
        expect(feImages[0]?.getAttribute("href"), `${label} feImage xraw`).toBe(expectedAcrossUrl);
        expect(feImages[1]?.getAttribute("href"), `${label} feImage yraw`).toBe(expectedDownUrl);

        detach();
      }
    } finally {
      getContextSpy.mockRestore();
      toDataUrlSpy.mockRestore();
    }
  });
});

describe("liquid-glass dark vibrancy CSS", () => {
  it("scopes glass plus-lighter rules to .dark and resets blend modes for reduced-transparency, high-contrast, and forced-colors", async () => {
    const css = await compiledGlobalCss(
      'class="liquid-glass-vibrant liquid-glass-vibrant-subtle liquid-glass-vibrant-rule media-overlay-vibrant media-overlay-vibrant-controls"',
    );
    const glassAdditiveRules: Rule[] = [];
    const mediaAdditiveRules: Rule[] = [];
    const resetMediaParams = new Set<string>();

    css.walkRules((rule) => {
      const hasPlusLighter = rule.nodes.some(
        (node) => node.type === "decl" && node.prop === "mix-blend-mode" && node.value === "plus-lighter",
      );
      const hasNormalReset = rule.nodes.some(
        (node) => node.type === "decl" && node.prop === "mix-blend-mode" && node.value === "normal",
      );
      if (hasPlusLighter && rule.selector.includes("liquid-glass-vibrant")) {
        glassAdditiveRules.push(rule);
      }
      if (hasPlusLighter && rule.selector.includes("media-overlay-vibrant")) {
        mediaAdditiveRules.push(rule);
      }
      if (hasNormalReset && rule.selector.includes("liquid-glass-vibrant") && rule.selector.includes("media-overlay-vibrant")) {
        if (rule.parent?.type === "atrule" && "name" in rule.parent && rule.parent.name === "media") {
          resetMediaParams.add(rule.parent.params);
        }
      }
    });

    expect(glassAdditiveRules.length).toBeGreaterThanOrEqual(3);
    for (const rule of glassAdditiveRules) {
      expect(rule.selector, "glass vibrancy must never activate in light mode").toMatch(/^\.dark\b/);
    }
    expect(mediaAdditiveRules.length).toBeGreaterThanOrEqual(2);

    const allResetParams = Array.from(resetMediaParams).join(" ");
    expect(allResetParams).toContain("prefers-reduced-transparency: reduce");
    expect(allResetParams).toContain("prefers-contrast: more");
    expect(allResetParams).toContain("forced-colors: active");
  });
});
