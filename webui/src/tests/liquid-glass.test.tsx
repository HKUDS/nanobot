import { render, screen, within, act, cleanup, waitFor } from "@testing-library/react";
import type { Window as HappyWindow } from "happy-dom";
import { useRef, createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachLiquidGlass, supportsBackdropRefraction, useLiquidGlass } from "@/lib/liquid-glass";
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ControlChevron } from "@/components/ui/control-chevron";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { floatingItemClassName, floatingPanelRowClassName } from "@/components/ui/floating-surface";
import { Input } from "@/components/ui/input";
import { DialogSearchRow } from "@/components/ui/search";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { hasTouchFocusIntent, installFocusModality } from "@/lib/focus-modality";
import { findCssFocusModalityViolations } from "../../scripts/check-focus-modality.mjs";
import { compiledGlobalCss } from "./compiled-global-css";
import { MotionGlobalConfig } from "motion/react";
import { Clipboard } from "@/icons";
import { AnimatedPresencePanel, BlurMorph, MorphCopyIcon, RollingNumber, SegmentedHighlight, ShakeBox, SlideSwap } from "@/components/ui/motion-primitives";
import { Scrollbar } from "@/components/ui/scrollbar";
import type { Document, Rule } from "postcss";
import { execFileSync, spawnSync } from "node:child_process";

describe("liquid-glass", () => {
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
      document.documentElement.dataset.themeStyle = "sunset";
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
      delete document.documentElement.dataset.themeStyle;
      delete document.documentElement.dataset.customBackground;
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

    it("defers theme refits while data-theme-snapshot is active and flushes once cleared", async () => {
      const { happyDOM } = window as unknown as HappyWindow;
      const toDataUrlSpy = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL");
      const el = makeSizedBox(180, 40, "20px");
      const detach = attachLiquidGlass(el, { rim: "along", refract: false });
      try {
        const countAfterMount = toDataUrlSpy.mock.calls.length;

        document.documentElement.setAttribute("data-theme-snapshot", "");
        el.style.setProperty("--lg-rim-shine", "0.22");
        document.documentElement.classList.add("dark");
        // happy-dom delivers mutations outside Vitest's fake clock. Keep the two batches separate.
        await happyDOM.waitUntilComplete();
        expect(toDataUrlSpy.mock.calls.length).toBe(countAfterMount);

        document.documentElement.removeAttribute("data-theme-snapshot");
        await happyDOM.waitUntilComplete();
        expect(toDataUrlSpy.mock.calls.length).toBe(countAfterMount + 1);
      } finally {
        detach();
        document.documentElement.removeAttribute("data-theme-snapshot");
        document.documentElement.classList.remove("dark");
      }
    });

    it("disables optical rim and bezel refraction in plain solid-color mode and reactively toggles with theme-style or custom-background", async () => {
      const { happyDOM } = window as unknown as HappyWindow;
      Object.defineProperty(navigator, "userAgent", {
        configurable: true,
        value: "Mozilla/5.0 Chrome/139.0.0.0 Safari/537.36",
      });
      delete document.documentElement.dataset.themeStyle;
      delete document.documentElement.dataset.customBackground;

      const observeSpy = vi.spyOn(globalThis.ResizeObserver.prototype, "observe");
      const disconnectSpy = vi.spyOn(globalThis.ResizeObserver.prototype, "disconnect");

      const capsule = makeSizedBox(160, 36, "18px", "superellipse(1.5)");
      const detach = attachLiquidGlass(capsule, { rim: "along", refract: true });
      try {
        expect(observeSpy).toHaveBeenCalledTimes(0);
        expect(disconnectSpy).toHaveBeenCalledTimes(0);
        expect(capsule.hasAttribute("data-lg-rim")).toBe(false);
        expect(capsule.style.getPropertyValue("--lg-rim")).toBe("");
        expect(capsule.hasAttribute("data-lg-refract")).toBe(false);
        expect(capsule.style.getPropertyValue("--lg-filter")).toBe("");

        document.documentElement.dataset.themeStyle = "sunset";
        await happyDOM.waitUntilComplete();
        expect(observeSpy).toHaveBeenCalledTimes(1);
        expect(capsule.hasAttribute("data-lg-rim")).toBe(true);
        expect(capsule.style.getPropertyValue("--lg-rim")).toContain("data:image/png");
        expect(capsule.hasAttribute("data-lg-refract")).toBe(true);
        expect(capsule.style.getPropertyValue("--lg-filter")).toMatch(/^url\("#nb-lg-\d+"\) var\(--lg-finish\)$/);

        delete document.documentElement.dataset.themeStyle;
        await happyDOM.waitUntilComplete();
        expect(disconnectSpy).toHaveBeenCalledTimes(1);
        expect(capsule.hasAttribute("data-lg-rim")).toBe(false);
        expect(capsule.style.getPropertyValue("--lg-rim")).toBe("");
        expect(capsule.hasAttribute("data-lg-refract")).toBe(false);
        expect(capsule.style.getPropertyValue("--lg-filter")).toBe("");

        document.documentElement.dataset.customBackground = "";
        await happyDOM.waitUntilComplete();
        expect(observeSpy).toHaveBeenCalledTimes(2);
        expect(capsule.hasAttribute("data-lg-rim")).toBe(true);
        expect(capsule.hasAttribute("data-lg-refract")).toBe(true);
      } finally {
        detach();
        observeSpy.mockRestore();
        disconnectSpy.mockRestore();
      }
    });
  });

  describe("liquid-glass bit-for-bit pixel parity", () => {
    const originalUA = navigator.userAgent;
    const originalDPR = window.devicePixelRatio;
    const originalRO = globalThis.ResizeObserver;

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
      delete document.documentElement.dataset.themeStyle;
      document.body.innerHTML = "";
    });

    it("produces 100% byte-for-byte identical ImageData and dataURLs across odd/even capsules, toolbars, panels, and corner shapes", () => {
      document.documentElement.dataset.themeStyle = "sunset";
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
          { width: 36, height: 36, rawRadius: "18px", expectedRadius: 18, exponent: 2, dpr: 2, shine: 0.35 },
          { width: 37, height: 37, rawRadius: "999px", expectedRadius: 18.5, cornerShape: "squircle", exponent: 4, dpr: 2, shine: 0.35 },
          { width: 160, height: 36, rawRadius: "18px", expectedRadius: 18, cornerShape: "superellipse(1.5)", exponent: 2 ** 1.5, dpr: 2, shine: 0.35 },
          { width: 161, height: 37, rawRadius: "18px", expectedRadius: 18, cornerShape: "squircle", exponent: 4, dpr: 1.5, shine: 0.25 },
          { width: 6, height: 36, rawRadius: "3px", expectedRadius: 3, exponent: 2, dpr: 1.5, shine: 0.35 },
          { width: 17, height: 19, rawRadius: "999px", expectedRadius: 8.5, exponent: 2, dpr: 1, shine: 0.35 },
          { width: 23, height: 13, rawRadius: "999px", expectedRadius: 6.5, exponent: 2, dpr: 1, shine: 0.35 },
          { width: 23, height: 19, rawRadius: "999px", expectedRadius: 9.5, exponent: 2, dpr: 1, shine: 0.35 },
          { width: 780, height: 56, rawRadius: "28px", expectedRadius: 28, exponent: 2, dpr: 2, shine: 0.35 },
          { width: 781, height: 57, rawRadius: "28px", expectedRadius: 28, cornerShape: "squircle", exponent: 4, dpr: 2, shine: 0.45 },
          { width: 320, height: 240, rawRadius: "16px", expectedRadius: 16, exponent: 2, dpr: 1, shine: 0.35 },
          { width: 320, height: 240, rawRadius: "16px", expectedRadius: 16, cornerShape: "squircle", exponent: 4, dpr: 2, shine: 0.35 },
          { width: 321, height: 183, rawRadius: "999px", expectedRadius: 91.5, exponent: 2, dpr: 1, shine: 0.35 },
          { width: 321, height: 241, rawRadius: "20px", expectedRadius: 20, cornerShape: "superellipse(3)", exponent: 8, dpr: 1.5, shine: 0.35 },
          { width: 259, height: 183, rawRadius: "20px", expectedRadius: 0, cornerShape: "square", exponent: 2, dpr: 1, shine: 0 },
        ];

        for (const tc of cases) {
          document.body.innerHTML = "";
          paintedLog.length = 0;
          Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: tc.dpr });

          const el = makeSizedBox(tc.width, tc.height, tc.rawRadius, tc.cornerShape);
          el.style.setProperty("--lg-rim-shine", String(tc.shine));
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
});

describe("ui-shape-system", () => {
  describe("UI shape system", () => {
    it.each(["center", "bottom"] as const)("declares a scroll owner inside the %s modal boundary", (placement) => {
      render(<Dialog open><DialogContent placement={placement}>
        <DialogTitle>Long dialog</DialogTitle>
        <DialogDescription>Content that can outgrow a keyboard-fitted frame.</DialogDescription>
      </DialogContent></Dialog>);
      const dialog = screen.getByRole("dialog");
      expect(dialog.parentElement).toHaveClass("items-start", placement === "bottom" ? "overflow-clip" : "overflow-y-auto");
      if (placement === "bottom") {
        expect(dialog).toHaveClass("overflow-y-auto", "max-h-[min(85dvh,100%,var(--app-viewport-height,100dvh))]");
      }
      expect(dialog.parentElement?.parentElement).toHaveAttribute("data-state", "open");
      expect(dialog).toHaveClass(placement === "bottom" ? "mt-auto" : "my-auto");
    });

    it("gives AlertDialogContent scroll ownership and visual-viewport height adaptation", () => {
      render(
        <AlertDialog open>
          <AlertDialogContent>
            <AlertDialogTitle>Confirm action</AlertDialogTitle>
            <AlertDialogDescription>Long confirmation body.</AlertDialogDescription>
          </AlertDialogContent>
        </AlertDialog>,
      );
      const alertDialog = screen.getByRole("alertdialog", { name: "Confirm action" });
      expect(alertDialog.parentElement).toHaveClass(
        "items-start",
        "overflow-y-auto",
        "overscroll-contain",
        "top-[var(--app-viewport-top,0px)]",
        "h-[var(--app-viewport-height,100%)]",
        "bottom-auto",
      );
      expect(alertDialog.parentElement?.parentElement).toHaveAttribute("data-state", "open");
      expect(alertDialog).toHaveClass("my-auto");
    });

    it("uses pill-shaped inputs and the shared radius for other controls", () => {
      render(
        <>
          <Button>Continue</Button>
          <Button size="sm" className="rounded-full">Save</Button>
          <Input aria-label="Name" />
          <Textarea aria-label="Description" />
        </>,
      );

      expect(screen.getByRole("button", { name: "Continue" })).toHaveClass("rounded-control");
      expect(screen.getByRole("button", { name: "Save" })).toHaveClass("rounded-full", "px-4");
      expect(screen.getByRole("textbox", { name: "Name" })).toHaveClass("rounded-full", "px-4");
      expect(screen.getByRole("textbox", { name: "Description" })).toHaveClass(
        "rounded-control",
      );
    });

    it("gives dialogs and alert dialogs one shared modal radius", () => {
      const dialog = render(
        <Dialog open>
          <DialogContent showCloseButton={false}>
            <DialogTitle>Edit name</DialogTitle>
            <DialogDescription>Choose a new name.</DialogDescription>
          </DialogContent>
        </Dialog>,
      );
      expect(screen.getByRole("dialog", { name: "Edit name" })).toHaveClass("rounded-modal");
      dialog.unmount();

      render(
        <AlertDialog open>
          <AlertDialogContent>
            <AlertDialogTitle>Delete item?</AlertDialogTitle>
            <AlertDialogDescription>This cannot be undone.</AlertDialogDescription>
          </AlertDialogContent>
        </AlertDialog>,
      );
      expect(screen.getByRole("alertdialog", { name: "Delete item?" })).toHaveClass(
        "rounded-modal",
      );
    });

    it("aligns the default dialog close button on the concentric corner and reserves header clearance only when shown", () => {
      const overlay = render(
        <Dialog open>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Edit name</DialogTitle>
              <DialogDescription>Choose a new name.</DialogDescription>
            </DialogHeader>
          </DialogContent>
        </Dialog>,
      );
      const dialog = screen.getByRole("dialog", { name: "Edit name" });
      expect(within(dialog).getByRole("button", { name: "Close" })).toHaveClass(
        "rounded-full",
        "h-8",
        "w-8",
        "end-4",
        "top-4",
      );
      expect(within(dialog).queryByText("Close")).not.toBeInTheDocument();
      expect(within(dialog).getByRole("heading", { name: "Edit name" }).parentElement).toHaveClass("pe-9");
      overlay.unmount();

      render(
        <Dialog open>
          <DialogContent padding="none" showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>Custom dialog</DialogTitle>
              <DialogDescription>Without overlay close button.</DialogDescription>
            </DialogHeader>
            <DialogFooter chrome>
              <Button variant="secondary" size="sm">Done</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>,
      );
      const customDialog = screen.getByRole("dialog", { name: "Custom dialog" });
      expect(within(customDialog).queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
      expect(within(customDialog).getByRole("heading", { name: "Custom dialog" }).parentElement).not.toHaveClass("pe-9");
      expect(within(customDialog).getByRole("button", { name: "Done" }).parentElement).toHaveClass("rounded-b-modal", "px-6");
    });

    it("keeps floating surfaces and their items on the shared radius scale", () => {
      render(
        <DropdownMenu open>
          <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Rename</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>,
      );

      expect(screen.getByRole("menu")).toHaveClass("rounded-floating", "z-[60]");
      expect(screen.getByRole("menuitem", { name: "Rename" })).toHaveClass(
        "rounded-control",
      );
    });

    it("keeps ControlChevron unclipped, outline buttons bordered, search placeholders muted, and tooltips topmost", () => {
      const inputRef = createRef<HTMLInputElement>();
      const { container } = render(
        <TooltipProvider>
          <Button variant="outline">Cancel</Button>
          <ControlChevron />
          <DialogSearchRow
            inputRef={inputRef}
            label="Search topics"
            value=""
            onChange={() => {}}
            onClear={() => {}}
            hasResults={false}
          />
          <Tooltip open>
            <TooltipTrigger asChild>
              <button type="button">Info</button>
            </TooltipTrigger>
            <TooltipContent>Topmost hint</TooltipContent>
          </Tooltip>
        </TooltipProvider>,
      );

      expect(screen.getByRole("button", { name: "Cancel" })).toHaveClass("border", "border-border");
      const chevron = container.querySelector('svg[data-icon="chevron-down"]');
      expect(chevron).toHaveAttribute("viewBox", "0 0 16 16");
      const searchInput = screen.getByRole("textbox", { name: "Search topics" });
      expect(searchInput).toHaveClass("placeholder:text-foreground/70", "dark:placeholder:text-foreground/85");
      expect(searchInput).not.toHaveClass("placeholder:text-foreground");
      expect(searchInput.parentElement).toHaveClass("session-search-input", "rounded-t-[inherit]");
      expect(searchInput.parentElement).not.toHaveClass("focus-within:ring-2");
      expect(screen.getByRole("tooltip").parentElement).toHaveClass("z-[100]");
    });
  });
});

describe("focus-modality", () => {
  describe("focus modality", () => {
    const cleanups: Array<() => void> = [];

    afterEach(() => {
      while (cleanups.length > 0) cleanups.pop()?.();
      document.body.innerHTML = "";
    });

    function setupModality() {
      const cleanup = installFocusModality(document);
      cleanups.push(cleanup);
      return cleanup;
    }

    it("keeps pointer modality across Shift+click, modifier keys, Escape, and shortcuts", () => {
      setupModality();
      const button = document.createElement("button");
      button.textContent = "View diff";
      document.body.append(button);

      expect(document.documentElement.dataset.focusModality).toBe("pointer");

      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, bubbles: true }));
      button.dispatchEvent(new MouseEvent("mousedown", { shiftKey: true, bubbles: true }));
      button.focus();
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, repeat: true, bubbles: true }));
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true }));
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", altKey: true, bubbles: true }));

      expect(document.documentElement.dataset.focusModality).toBe("pointer");
    });

    it("enters keyboard modality on keyboard navigation and keeps it across Escape until pointer input", () => {
      setupModality();
      const button = document.createElement("button");
      document.body.append(button);
      button.focus();

      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      expect(document.documentElement.dataset.focusModality).toBe("keyboard");

      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(document.documentElement.dataset.focusModality).toBe("keyboard");

      button.dispatchEvent(new MouseEvent("mousedown", { shiftKey: true, bubbles: true }));
      expect(document.documentElement.dataset.focusModality).toBe("pointer");

      button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      expect(document.documentElement.dataset.focusModality).toBe("keyboard");

      button.dispatchEvent(new Event("touchstart", { bubbles: true }));
      expect(document.documentElement.dataset.focusModality).toBe("pointer");

      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(document.documentElement.dataset.focusModality).toBe("keyboard");
    });

    it("keeps touch intent through a compatibility mousedown until mouse or keyboard navigation", () => {
      setupModality();
      document.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch" }));
      document.dispatchEvent(new MouseEvent("mousedown"));
      expect(hasTouchFocusIntent(document)).toBe(true);

      document.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
      expect(hasTouchFocusIntent(document)).toBe(false);
      document.dispatchEvent(new Event("touchstart"));
      expect(hasTouchFocusIntent(document)).toBe(true);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
      expect(hasTouchFocusIntent(document)).toBe(false);
    });

    it("distinguishes text-entry editing from keyboard focus navigation", () => {
      setupModality();
      const input = document.createElement("input");
      const textarea = document.createElement("textarea");
      document.body.append(input, textarea);

      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(document.documentElement.dataset.focusModality).toBe("pointer");

      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(document.documentElement.dataset.focusModality).toBe("keyboard");

      textarea.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      textarea.focus();
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(document.documentElement.dataset.focusModality).toBe("pointer");

      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      expect(document.documentElement.dataset.focusModality).toBe("keyboard");
    });

    it("gates Tailwind focus-visible variants, base outlines, and composite inputs on keyboard modality while preserving explicit accessibility modes", async () => {
      const css = await compiledGlobalCss(
        'class="focus-visible:ring-2 group-focus-visible:ring-2 peer-focus-visible:ring-2 has-focus-visible:ring-2 forced-colors:focus:[outline:auto]"',
      );
      const selectors: string[] = [];
      let hasBaseReset = false;
      let hasKeyboardBaseOutline = false;
      let hasExplicitA11yBaseOutline = false;
      let hasKeyboardCompositeInputRing = false;

      css.walkRules((rule) => {
        if (rule.selector.includes("focus-visible")) selectors.push(rule.selector);
        if (rule.selector === ":focus-visible") {
          const isA11yMedia = rule.parent?.type === "atrule"
            && rule.parent.name === "media"
            && rule.parent.params.includes("prefers-contrast: more")
            && rule.parent.params.includes("forced-colors: active");
          if (isA11yMedia) {
            hasExplicitA11yBaseOutline = rule.nodes.some((node) => node.type === "decl" && node.prop === "outline" && node.value.includes("Highlight"));
          } else if (rule.nodes.some((node) => node.type === "decl" && node.prop === "outline" && node.value === "none")) {
            hasBaseReset = true;
          }
        }
        if (rule.selector === ':where(:root:not([data-focus-modality="pointer"])) :focus-visible') {
          hasKeyboardBaseOutline = rule.nodes.some((node) => node.type === "decl" && node.prop === "outline" && node.value.includes("solid"));
        }
        if (
          rule.selector.includes(':where(:root:not([data-focus-modality="pointer"]))')
          && rule.selector.includes("input.touch-text-input:not(.glass-field, .appearance-size-input):focus-visible")
        ) {
          hasKeyboardCompositeInputRing = rule.nodes.some((node) => node.type === "decl" && node.prop === "box-shadow");
        }
      });

      expect(selectors.some((selector) =>
        selector === ':where(:root:not([data-focus-modality="pointer"])) .focus-visible\\:ring-2:focus-visible',
      )).toBe(true);
      expect(selectors.some((selector) =>
        selector.includes(':where(:root:not([data-focus-modality="pointer"])) .group:focus-visible .group-focus-visible\\:ring-2'),
      )).toBe(true);
      expect(selectors.some((selector) =>
        selector.includes(':where(:root:not([data-focus-modality="pointer"])) .peer:focus-visible ~ .peer-focus-visible\\:ring-2'),
      )).toBe(true);
      expect(selectors.some((selector) =>
        selector.includes(':where(:root:not([data-focus-modality="pointer"])) .has-focus-visible\\:ring-2:has(:focus-visible)'),
      )).toBe(true);
      expect(hasBaseReset).toBe(true);
      expect(hasKeyboardBaseOutline).toBe(true);
      expect(hasExplicitA11yBaseOutline).toBe(true);
      expect(hasKeyboardCompositeInputRing).toBe(true);
      expect(findCssFocusModalityViolations(css.toString(), "globals.css")).toEqual([]);
    });
  });
});

describe("motion-primitives", () => {
  const originalSkip = MotionGlobalConfig.skipAnimations;

  afterEach(() => {
    MotionGlobalConfig.skipAnimations = originalSkip;
  });

  describe("motion-primitives", () => {
    it("renders BlurMorph across text, icon, and block modes in both animated and reduced paths", () => {
      for (const skip of [true, false]) {
        MotionGlobalConfig.skipAnimations = skip;
        const { rerender, unmount } = render(
          <BlurMorph contentKey="a" variant="text">Alpha</BlurMorph>,
        );
        expect(screen.getByText("Alpha")).toBeInTheDocument();
        rerender(<BlurMorph contentKey="b" variant="block">Beta</BlurMorph>);
        expect(screen.getByText("Beta")).toBeInTheDocument();
        rerender(<BlurMorph contentKey="c" variant="icon">Icon</BlurMorph>);
        expect(screen.getByText("Icon")).toBeInTheDocument();
        unmount();
      }
    });

    it("swaps idle and check icons cleanly in MorphCopyIcon", () => {
      const { container, rerender } = render(<MorphCopyIcon copied={false} icon={Clipboard} />);
      expect(container.querySelector('[data-icon="clipboard"]')).not.toBeNull();
      rerender(<MorphCopyIcon copied={true} icon={Clipboard} />);
      expect(container.querySelector('[data-icon="check"]')).not.toBeNull();
    });

    it("preserves exact single-copy textContent in RollingNumber across numeric and formatted updates", () => {
      for (const skip of [true, false]) {
        MotionGlobalConfig.skipAnimations = skip;
        const { container, rerender, unmount } = render(<RollingNumber value={42} />);
        expect(container.firstElementChild?.textContent).toBe("42");

        rerender(<RollingNumber value={105} />);
        if (skip) expect(container.firstElementChild?.textContent).toBe("105");

        rerender(<RollingNumber value={9} />);
        if (skip) expect(container.firstElementChild?.textContent).toBe("9");

        rerender(<RollingNumber value="1.4M" numericValue={1_400_000} />);
        if (skip) expect(container.firstElementChild?.textContent).toBe("1.4M");

        rerender(<RollingNumber value="-" />);
        if (skip) expect(container.firstElementChild?.textContent).toBe("-");
        unmount();
      }
    });

    it("mounts and unmounts AnimatedPresencePanel cleanly", () => {
      for (const skip of [true, false]) {
        MotionGlobalConfig.skipAnimations = skip;
        const { rerender, unmount } = render(
          <AnimatedPresencePanel open={false}>Hidden body</AnimatedPresencePanel>,
        );
        expect(screen.queryByText("Hidden body")).toBeNull();
        rerender(<AnimatedPresencePanel open={true}>Visible body</AnimatedPresencePanel>);
        if (skip) expect(screen.getByText("Visible body")).toBeVisible();
        else expect(screen.getByText("Visible body")).toBeInTheDocument();
        rerender(<AnimatedPresencePanel open={false}>Visible body</AnimatedPresencePanel>);
        if (skip) expect(screen.queryByText("Visible body")).toBeNull();
        unmount();
      }
    });

    it("renders ShakeBox, SegmentedHighlight, and SlideSwap in animated and skipped modes", () => {
      for (const skip of [true, false]) {
        MotionGlobalConfig.skipAnimations = skip;
        const { container, rerender, unmount } = render(
          <div>
            <ShakeBox trigger={0}><span>Field</span></ShakeBox>
            <SegmentedHighlight layoutId="test-pill" className="pill" />
            <SlideSwap contentKey="step-1" direction={1}><span>Step 1</span></SlideSwap>
          </div>,
        );
        expect(screen.getByText("Field")).toBeVisible();
        expect(container.querySelector(".pill")).toHaveAttribute("aria-hidden", "true");
        expect(screen.getByText("Step 1")).toBeVisible();
        rerender(
          <div>
            <ShakeBox trigger={1}><span>Field</span></ShakeBox>
            <SegmentedHighlight layoutId="test-pill" className="pill" />
            <SlideSwap contentKey="step-2" direction={-1}><span>Step 2</span></SlideSwap>
          </div>,
        );
        if (skip) expect(screen.getByText("Step 2")).toBeVisible();
        else expect(screen.getByText("Step 2")).toBeInTheDocument();
        unmount();
      }
    });
  });
});

describe("scrollbar", () => {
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

      expect(frames.pendingCount()).toBe(1);
      frames.flush();

      const firstWriteIndex = log.findIndex((entry) => entry.startsWith("write:"));
      expect(firstWriteIndex).toBeGreaterThan(0);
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

      scroller.scrollLeft = -200;
      document.documentElement.dir = "rtl";
      await waitFor(() => expect(frames.pendingCount()).toBe(1));
      frames.flush();
      expect(getComputedStyleSpy).not.toHaveBeenCalled();
      expect(thumb.style.transform).toBe("translateX(-100px)");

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
        get: () => Math.max(scrollHeight, (Number.parseFloat(rail.style.height) || 0) + 12),
      });
      Object.defineProperty(list, "scrollTop", { configurable: true, writable: true, value: 0 });

      frames.flush();
      expect(rail.hidden).toBe(false);
      expect(rail.style.height).toBe("184px");

      clientHeight = 48;
      scrollHeight = 48;
      ro.trigger(list);
      frames.flush();
      expect(rail.style.height).toBe("32px");
      expect(frames.pendingCount()).toBe(1);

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
});

describe("touch-input", () => {
  describe("touch form typography", () => {
    it("keeps the touch baseline and desktop text roles on compact shared fields", () => {
      render(<>
        <Input aria-label="Name" />
        <Input aria-label="Address" className="text-[13px]" />
        <Textarea aria-label="Pairing code" className="font-mono text-xs" />
      </>);
      for (const field of screen.getAllByRole("textbox")) {
        expect(field).toHaveClass("touch-text-input");
      }
      expect(screen.getByLabelText("Name")).toHaveClass("text-ui-body");
      expect(screen.getByLabelText("Address")).toHaveClass("text-[13px]");
      expect(screen.getByLabelText("Pairing code")).toHaveClass("text-xs", "font-mono");
    });

    it("emits the baseline after compact utilities, only for opted-in touch fields", async () => {
      const css = await compiledGlobalCss('class="touch-text-input text-xs text-sm text-ui-body text-[13px] text-[19px]"');
      let baseline = -1;
      let index = 0;
      const compact: number[] = [];
      css.walkRules((rule) => {
        index++;
        if ([".text-xs", ".text-sm", ".text-ui-body", ".text-\\[13px\\]"].includes(rule.selector)) compact.push(index);
        if (rule.selector !== ".touch-text-input") return;
        baseline = index;
        expect(rule.parent).toMatchObject({ type: "atrule", name: "media", params: "(pointer: coarse)" });
        expect(rule.nodes).toContainEqual(expect.objectContaining({ prop: "font-size", value: "max(16px, 1rem)" }));
      });
      expect(compact).toHaveLength(4);
      expect(baseline).toBeGreaterThan(Math.max(...compact));
    });

    it("emits coarse-pointer touch target expansions, keyboard-gated glass-field focus rings, and custom-background accessibility overrides", async () => {
      const css = await compiledGlobalCss('class="touch-target-hit icon-action glass-field segmented-control text-muted-foreground/60"');
      const selectors: string[] = [];
      let hasReducedTransparencyCustomBg = false;
      let hasWebkitBackdrop = false;
      let hasPointerGlassFieldRing = false;
      let hasKeyboardGatedGlassFieldRing = false;

      css.walkRules((rule) => {
        selectors.push(rule.selector);
        if (rule.selector === ".glass-field:focus-visible") {
          const hasShadow = rule.nodes.some((node) => node.type === "decl" && node.prop === "box-shadow");
          if (hasShadow) hasPointerGlassFieldRing = true;
        }
        if (rule.selector === ':where(:root:not([data-focus-modality="pointer"])) .glass-field:focus-visible') {
          const hasShadow = rule.nodes.some((node) => node.type === "decl" && node.prop === "box-shadow");
          if (hasShadow) hasKeyboardGatedGlassFieldRing = true;
        }
        if (
          rule.parent?.type === "atrule"
          && rule.parent.name === "media"
          && rule.parent.params.includes("prefers-reduced-transparency: reduce")
          && rule.selector.includes("html[data-custom-background]")
        ) {
          hasReducedTransparencyCustomBg = true;
        }
        if (rule.selector.includes("html[data-custom-background]")) {
          if (rule.nodes.some((node) => node.type === "decl" && node.prop === "-webkit-backdrop-filter")) {
            hasWebkitBackdrop = true;
          }
        }
      });

      expect(selectors.some((s) => s.includes(".touch-target-hit::before"))).toBe(true);
      expect(selectors.some((s) => s.includes(".icon-action:not(.thread-composer-round-action)::before"))).toBe(true);
      expect(selectors.some((s) => s.includes('[role="tab"]::before'))).toBe(true);
      expect(selectors.some((s) => s.includes(".settings-control > button.settings-hover::before"))).toBe(true);
      expect(selectors.some((s) => s.includes(".segmented-control > button::before"))).toBe(true);
      expect(hasPointerGlassFieldRing).toBe(false);
      expect(hasKeyboardGatedGlassFieldRing).toBe(true);
      expect(hasReducedTransparencyCustomBg).toBe(true);
      expect(hasWebkitBackdrop).toBe(true);
    });

    it("restores visible control borders, segmented thumb contrast, dark link tokens, and muted/30 legibility without pointer focus rings", async () => {
      const { unmount } = render(<Button variant="secondary">Secondary action</Button>);
      expect(screen.getByRole("button", { name: "Secondary action" })).toHaveClass("glass-control", "border");
      unmount();

      const css = await compiledGlobalCss(
        'class="dark glass-control glass-field segmented-control segmented-control-indicator text-muted-foreground/30 border border-input"',
      );
      const splitTopLevelSelectors = (selector: string): string[] => {
        const parts: string[] = [];
        let depth = 0;
        let start = 0;
        for (let i = 0; i < selector.length; i += 1) {
          if (selector[i] === "(") depth += 1;
          else if (selector[i] === ")") depth = Math.max(0, depth - 1);
          else if (selector[i] === "," && depth === 0) {
            parts.push(selector.slice(start, i).trim());
            start = i + 1;
          }
        }
        parts.push(selector.slice(start).trim());
        return parts.filter(Boolean);
      };
      const baseRules = new Map<string, Record<string, string>>();
      const highContrastRules = new Map<string, Record<string, string>>();

      css.walkRules((rule) => {
        const decls: Record<string, string> = {};
        rule.walkDecls((decl) => {
          decls[decl.prop] = decl.value.trim();
        });
        const selectors = splitTopLevelSelectors(rule.selector);
        if (rule.parent?.type === "root") {
          for (const selector of selectors) {
            baseRules.set(selector, { ...baseRules.get(selector), ...decls });
          }
        } else if (
          rule.parent?.type === "atrule"
          && rule.parent.name === "media"
          && rule.parent.params === "(prefers-contrast: more)"
        ) {
          for (const selector of selectors) {
            highContrastRules.set(selector, { ...highContrastRules.get(selector), ...decls });
          }
        }
      });

      expect(baseRules.get(":root")?.["--control-border"]).toBe("38 7% 54%");
      expect(baseRules.get(":root")?.["--input"]).toBe("var(--control-border)");
      expect(baseRules.get(".dark")?.["--control-border"]).toBe("0 0% 48%");
      expect(baseRules.get(".dark")?.["--input"]).toBe("var(--control-border)");
      expect(baseRules.get(".dark")?.["--content-link"]).toBe("#2eaec4");

      expect(baseRules.get(".glass-control")?.["border-color"]).toBe("hsl(var(--control-border))");
      expect(baseRules.get(".glass-control")?.["--border"]).toBe("var(--control-border)");
      expect(highContrastRules.get(".glass-control")?.["border-color"]).toBe("hsl(var(--foreground))");

      expect(baseRules.get(".segmented-control")?.["background-color"]).toBe("var(--segmented-track-bg)");
      expect(baseRules.get(".segmented-control")?.["outline"]).toBe("1px solid var(--segmented-track-border)");
      expect(baseRules.get(".segmented-control-indicator")?.["background-color"]).toBe("var(--segmented-thumb-bg)");
      expect(baseRules.get(".segmented-control-indicator")?.["border"]).toBe("1px solid var(--segmented-thumb-border)");
      expect(baseRules.get(".segmented-control-indicator")?.["box-shadow"]).toBe("var(--segmented-thumb-shadow)");

      expect(baseRules.get(".text-muted-foreground\\/30")?.["color"]).toBe("hsl(var(--muted-foreground) / 0.94)");
      expect(findCssFocusModalityViolations(css.toString(), "globals.css")).toEqual([]);
    });

    it("prevents coarse-pointer touch hit-box overlaps and SegmentedControl clipping", async () => {
      const css = await compiledGlobalCss(
        'class="touch-target-hit icon-action segmented-control segmented-control-option absolute [@media(pointer:coarse)]:min-h-11"',
      );
      const coarseRules: Rule[] = [];
      css.walkRules((rule) => {
        if (rule.parent?.type === "atrule" && rule.parent.name === "media" && rule.parent.params === "(pointer: coarse)") {
          coarseRules.push(rule);
        }
      });
      const declsFor = (needle: string) =>
        coarseRules
          .filter((rule) => rule.selector.split(",").map((part) => part.trim()).includes(needle))
          .flatMap((rule) => rule.nodes.filter((node) => node.type === "decl"));

      // In-flow coarse touch controls reserve real horizontal layout width and keep ::before within 100% width.
      for (const selector of [
        ".touch-target-hit",
        ':where(.icon-action:not(.thread-composer-round-action):not(.absolute))',
        '[role="tab"]',
        ".settings-control > button.settings-hover",
        ".segmented-control > button",
      ]) {
        expect(declsFor(selector), selector).toContainEqual(expect.objectContaining({ prop: "min-width", value: "2.75rem" }));
      }
      for (const selector of [
        ".touch-target-hit::before",
        ".icon-action:not(.thread-composer-round-action)::before",
        '[role="tab"]::before',
        ".settings-control > button.settings-hover::before",
        ".segmented-control > button::before",
      ]) {
        const widths = declsFor(selector).filter((decl) => decl.prop === "width").map((decl) => decl.value);
        expect(widths, selector).toContain("100%");
        expect(widths, selector).not.toContain("max(100%, 2.75rem)");
        expect(widths, selector).not.toContain("max(100%, 2.5rem)");
      }

      // Stacked file-edit diff toggles reserve real 44px row height so adjacent rows do not overlap vertically.
      expect(declsFor('[data-testid="file-edit-diff-toggle"]')).toContainEqual(
        expect.objectContaining({ prop: "min-height", value: "2.75rem" }),
      );

      // SegmentedControl options must not clip their own ::before touch targets.
      const segmentedDecls = declsFor(".segmented-control > button");
      expect(segmentedDecls).toContainEqual(expect.objectContaining({ prop: "overflow", value: "visible" }));
      expect(segmentedDecls).not.toContainEqual(expect.objectContaining({ prop: "overflow-x", value: "clip" }));

      // Stacked floating menu items and panel rows use real 44px coarse row height instead of overhanging ::before.
      for (const classList of [floatingItemClassName, floatingPanelRowClassName]) {
        expect(classList.split(/\s+/)).not.toContain("touch-target-hit");
        expect(classList.split(/\s+/)).toContain("[@media(pointer:coarse)]:min-h-11");
      }
    });
  });
});

describe("locale-typography", () => {
  it("routes font-sans through --font-sans, defines locale-aware CJK stacks, and scopes Open Sans Fallback to Latin", async () => {
    const css = await compiledGlobalCss('class="windows font-sans"');
    const splitTopLevelSelectors = (selector: string): string[] => {
      const parts: string[] = [];
      let depth = 0;
      let start = 0;
      for (let i = 0; i < selector.length; i += 1) {
        if (selector[i] === "(") depth += 1;
        else if (selector[i] === ")") depth = Math.max(0, depth - 1);
        else if (selector[i] === "," && depth === 0) {
          parts.push(selector.slice(start, i).trim());
          start = i + 1;
        }
      }
      parts.push(selector.slice(start).trim());
      return parts.filter(Boolean);
    };

    const rulesBySelector = new Map<string, Record<string, string>>();
    const fallbackFaces: Array<{ style: string; unicodeRange: string }> = [];

    css.walkRules((rule) => {
      const decls: Record<string, string> = {};
      rule.walkDecls((decl) => {
        decls[decl.prop] = decl.value.trim();
      });
      for (const selector of splitTopLevelSelectors(rule.selector)) {
        rulesBySelector.set(selector, { ...rulesBySelector.get(selector), ...decls });
      }
    });

    css.walkAtRules("font-face", (atRule) => {
      const decls: Record<string, string> = {};
      atRule.walkDecls((decl) => {
        decls[decl.prop] = decl.value.trim();
      });
      if (decls["font-family"]?.replaceAll('"', "") === "Open Sans Fallback") {
        fallbackFaces.push({
          style: decls["font-style"] ?? "",
          unicodeRange: decls["unicode-range"] ?? "",
        });
      }
    });

    const simplifiedFonts = [
      "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei UI", "Microsoft YaHei",
    ];

    for (const selector of [".font-sans", "body"]) {
      const family = rulesBySelector.get(selector)?.["font-family"] ?? "";
      expect(family, selector).toContain("var(--font-sans");
      for (const scFont of simplifiedFonts) {
        expect(family, `${selector} should not hardcode ${scFont}`).not.toContain(scFont);
      }
    }

    for (const selector of [":root", ":root.windows"]) {
      const stack = rulesBySelector.get(selector)?.["--font-sc"] ?? "";
      for (const font of simplifiedFonts) expect(stack, selector).toContain(`"${font}"`);
      expect(stack, selector).toMatch(selector === ":root" ? /^"PingFang SC"/ : /^"Microsoft YaHei UI"/);
    }
    const simplifiedSelectors = ["zh-CN", "zh-Hans", "zh-SG"].map(lang => `:is(:root, [lang]):lang(${lang})`);
    for (const selector of [":root", ...simplifiedSelectors]) {
      const stack = rulesBySelector.get(selector)?.["--font-sans"] ?? "";
      expect(stack, selector).toMatch(/^"Open Sans",\s*"Open Sans Fallback",\s*var\(--font-sc\)/);
      expect(rulesBySelector.get(selector)?.["--font-reading"], selector).toBe("var(--font-sans)");
    }

    const localeExpectations: Array<{ selector: string; expected: string[] }> = [
      {
        selector: ":is(:root, [lang]):lang(zh-TW)",
        expected: [
          "Open Sans",
          "Open Sans Fallback",
          "PingFang TC",
          "Noto Sans CJK TC",
          "Noto Sans TC",
          "Microsoft JhengHei UI",
          "Microsoft JhengHei",
        ],
      },
      {
        selector: ":is(:root, [lang]):lang(zh-Hant)",
        expected: ["PingFang TC", "Noto Sans TC", "Microsoft JhengHei"],
      },
      {
        selector: ":is(:root, [lang]):lang(ja)",
        expected: [
          "Open Sans",
          "Open Sans Fallback",
          "Hiragino Sans",
          "Hiragino Kaku Gothic ProN",
          "Noto Sans CJK JP",
          "Noto Sans JP",
          "Yu Gothic UI",
          "Yu Gothic",
          "Meiryo",
        ],
      },
      {
        selector: ":is(:root, [lang]):lang(ko)",
        expected: [
          "Open Sans",
          "Open Sans Fallback",
          "Apple SD Gothic Neo",
          "Noto Sans CJK KR",
          "Noto Sans KR",
          "Malgun Gothic",
        ],
      },
    ];

    for (const { selector, expected } of localeExpectations) {
      const decls = rulesBySelector.get(selector);
      const stack = decls?.["--font-sans"] ?? "";
      expect(decls?.["--font-reading"], selector).toBe("var(--font-sans)");
      for (const font of expected) {
        expect(stack, `${selector} missing ${font}`).toContain(font);
      }
      expect(stack, selector).not.toContain("var(--font-sc)");
      for (const scFont of simplifiedFonts) {
        expect(stack, `${selector} leaked ${scFont}`).not.toContain(scFont);
      }
    }

    expect(fallbackFaces).toHaveLength(2);
    expect(fallbackFaces.map((face) => face.style).sort()).toEqual(["italic", "normal"]);
    for (const face of fallbackFaces) {
      expect(face.unicodeRange, face.style).toContain("U+0000-024F");
      const ranges = face.unicodeRange.split(",").map((part) => part.trim());
      for (const range of ranges) {
        const match = range.match(/^U\+([0-9A-Fa-f]+)(?:-([0-9A-Fa-f]+))?$/);
        expect(match, `valid unicode-range token ${range}`).not.toBeNull();
        const start = Number.parseInt(match![1], 16);
        const end = match![2] ? Number.parseInt(match![2], 16) : start;
        expect(end < 0x0400 || start >= 0x1E00, `${range} overlaps non-Latin script`).toBe(true);
        expect(end < 0x3000 || start >= 0xFEFF, `${range} overlaps CJK/Hangul range`).toBe(true);
      }
    }
  });
});

describe("sidebar-hover-css", () => {
  describe("touch and hover isolation", () => {
    it("keeps touch targets roomy for coarse pointers", async () => {
      const css = await compiledGlobalCss('class="touch-target h-6 w-6"');
      const targets: Rule[] = [];
      css.walkRules(".touch-target", rule => { targets.push(rule); });
      expect(targets).toHaveLength(1);
      expect(targets[0].parent).toMatchObject({ type: "atrule", name: "media", params: "(pointer: coarse)" });
      for (const prop of ["min-width", "min-height"]) {
        expect(targets[0].nodes).toContainEqual(expect.objectContaining({ prop, value: "2.75rem" }));
      }
    });

    it("gates ordinary and named-group hover CSS without gating keyboard focus", async () => {
      const css = await compiledGlobalCss('class="media-hover:group-hover:opacity-0 media-hover:group-hover/section:opacity-100 focus-visible:outline-none"');
      const hoverSelectors: string[] = [];
      const focusSelectors: string[] = [];
      css.walkRules((rule) => {
        if (!rule.selector.includes("media-hover") && !rule.selector.includes("outline-none:focus-visible")) return;
        if (rule.selector.includes(":hover")) {
          hoverSelectors.push(rule.selector);
          let parent: Rule["parent"] | Document = rule.parent;
          let hoverMedia = false;
          while (parent) {
            if (parent.type === "atrule" && "name" in parent
              && parent.name === "media" && parent.params === "(hover: hover)") {
              hoverMedia = true;
            }
            parent = parent.parent;
          }
          expect(hoverMedia, rule.selector).toBe(true);
        }
        if (rule.selector.includes(":focus-visible")) {
          focusSelectors.push(rule.selector);
          expect(rule.parent?.type).toBe("root");
        }
      });
      expect(hoverSelectors.some((selector) => selector.includes("group:hover"))).toBe(true);
      expect(hoverSelectors.some((selector) => selector.includes("group\\/section:hover"))).toBe(true);
      expect(focusSelectors.length).toBeGreaterThan(0);
    });
  });
});

describe("bun-react-runtime", () => {
  const root = process.cwd();
  const bunError = spawnSync("bun", ["--version"], { timeout: 10_000 }).error;
  const bunAvailable = !(bunError && "code" in bunError && bunError.code === "ENOENT");

  it.skipIf(!bunAvailable)("Bun loads React runtime code for the packaged Vite SSR build", () => {
    const html = execFileSync("bun", ["--eval", `
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import { jsx } from "react/jsx-runtime";
      console.log(renderToStaticMarkup(createElement("div", null, jsx("span", {children: "ready"}))));
    `], { cwd: root, encoding: "utf8", timeout: 10_000 });
    expect(html.trim()).toBe("<div><span>ready</span></div>");
  });
});
