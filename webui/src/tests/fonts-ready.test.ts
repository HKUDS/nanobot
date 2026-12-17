import { afterEach, describe, expect, it, vi } from "vitest";

import { areFontsReady, onFontsReady, resetFontsReadyForTests } from "@/lib/fonts-ready";

describe("fonts-ready shared cache", () => {
  const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");

  afterEach(() => {
    resetFontsReadyForTests();
    if (originalFonts) {
      Object.defineProperty(document, "fonts", originalFonts);
    }
    vi.restoreAllMocks();
  });

  it("accesses document.fonts.ready only once while loading and never again after settling", async () => {
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const readyGetter = vi.fn(() => readyPromise);
    const mockFonts = {
      status: "loading" as const,
      get ready() {
        return readyGetter();
      },
    };
    Object.defineProperty(document, "fonts", { value: mockFonts, configurable: true });

    const cb1 = vi.fn();
    const cb2 = vi.fn();
    const cb3 = vi.fn();

    expect(areFontsReady()).toBe(false);
    const unsub1 = onFontsReady(cb1);
    const unsub2 = onFontsReady(cb2);
    onFontsReady(cb3);

    // Three subscribers share one single read of document.fonts.ready.
    expect(readyGetter).toHaveBeenCalledTimes(1);

    // Unsubscribed listeners are not notified when fonts resolve.
    unsub2();
    resolveReady();
    await readyPromise;
    await Promise.resolve();

    expect(cb1).toHaveBeenCalledTimes(1);
    expect(cb2).not.toHaveBeenCalled();
    expect(cb3).toHaveBeenCalledTimes(1);
    expect(areFontsReady()).toBe(true);

    // Subsequent mounts never re-invoke the document.fonts.ready getter or queue callbacks.
    const cb4 = vi.fn();
    const cb5 = vi.fn();
    onFontsReady(cb4);
    onFontsReady(cb5);
    unsub1();

    expect(readyGetter).toHaveBeenCalledTimes(1);
    expect(cb4).not.toHaveBeenCalled();
    expect(cb5).not.toHaveBeenCalled();
  });

  it("short-circuits immediately when document.fonts.status is already loaded without touching ready", () => {
    const readyGetter = vi.fn(() => Promise.resolve());
    const mockFonts = {
      status: "loaded" as const,
      get ready() {
        return readyGetter();
      },
    };
    Object.defineProperty(document, "fonts", { value: mockFonts, configurable: true });

    const cb = vi.fn();
    expect(areFontsReady()).toBe(true);
    onFontsReady(cb);
    onFontsReady(cb);

    expect(readyGetter).not.toHaveBeenCalled();
    expect(cb).not.toHaveBeenCalled();
  });

  it("re-arms once for dynamic loaded -> loading -> loaded font waves without polling ready while loaded", async () => {
    let status: FontFaceSetLoadStatus = "loaded";
    let resolveWave!: () => void;
    let wavePromise = new Promise<void>((resolve) => {
      resolveWave = resolve;
    });
    const readyGetter = vi.fn(() => wavePromise);
    const mockFonts = {
      get status() {
        return status;
      },
      get ready() {
        return readyGetter();
      },
    };
    Object.defineProperty(document, "fonts", { value: mockFonts, configurable: true });

    // Initial loaded state: zero ready reads.
    const cb0 = vi.fn();
    expect(areFontsReady()).toBe(true);
    onFontsReady(cb0);
    expect(readyGetter).not.toHaveBeenCalled();
    expect(cb0).not.toHaveBeenCalled();

    // Dynamic lazy-loaded CSS (e.g. KaTeX) transitions status from loaded -> loading.
    status = "loading";
    expect(areFontsReady()).toBe(false);
    const cb1 = vi.fn();
    const cb2 = vi.fn();
    onFontsReady(cb1);
    onFontsReady(cb2);
    expect(readyGetter).toHaveBeenCalledTimes(1);

    // Wave completes: status returns to loaded before ready resolves.
    status = "loaded";
    resolveWave();
    await wavePromise;
    await Promise.resolve();

    expect(cb1).toHaveBeenCalledTimes(1);
    expect(cb2).toHaveBeenCalledTimes(1);
    expect(areFontsReady()).toBe(true);

    // Subsequent loaded mounts never touch ready again.
    const cb3 = vi.fn();
    onFontsReady(cb3);
    expect(readyGetter).toHaveBeenCalledTimes(1);
    expect(cb3).not.toHaveBeenCalled();

    // A second dynamic wave re-arms cleanly as well.
    wavePromise = new Promise<void>((resolve) => {
      resolveWave = resolve;
    });
    status = "loading";
    const cb4 = vi.fn();
    onFontsReady(cb4);
    expect(readyGetter).toHaveBeenCalledTimes(2);
    status = "loaded";
    resolveWave();
    await wavePromise;
    await Promise.resolve();
    expect(cb4).toHaveBeenCalledTimes(1);
  });

  it("handles missing document.fonts safely", () => {
    Object.defineProperty(document, "fonts", { value: undefined, configurable: true });

    const cb = vi.fn();
    expect(areFontsReady()).toBe(true);
    const unsub = onFontsReady(cb);
    unsub();

    expect(cb).not.toHaveBeenCalled();
  });

  it("settles cleanly without throwing when document.fonts.ready rejects", async () => {
    const readyGetter = vi.fn(() => Promise.reject(new Error("font load failed")));
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        status: "loading" as const,
        get ready() {
          return readyGetter();
        },
      },
    });

    const cb = vi.fn();
    onFontsReady(cb);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(readyGetter).toHaveBeenCalledTimes(1);
    expect(cb).not.toHaveBeenCalled();
    expect(areFontsReady()).toBe(true);

    // Subsequent calls remain settled and do not re-invoke ready.
    onFontsReady(cb);
    expect(readyGetter).toHaveBeenCalledTimes(1);
  });
});
