import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTheme } from "@/hooks/useTheme";

describe("useTheme", () => {
  let systemDark = false;
  let mediaEvents: EventTarget;
  let restoreNativeTransition: (() => void) | undefined;

  function deferNativeCapture() {
    const previous = Object.getOwnPropertyDescriptor(document, "startViewTransition");
    let update!: () => void;
    let ready!: () => void;
    let finish!: () => void;
    const transition = {
      ready: new Promise<void>(resolve => { ready = resolve; }),
      finished: new Promise<void>(resolve => { finish = resolve; }),
      skipTransition: vi.fn(),
    };
    const start = vi.fn((callback: () => void) => { update = callback; return transition; });
    Object.defineProperty(document, "startViewTransition", { configurable: true, value: start });
    restoreNativeTransition = () => {
      if (previous) Object.defineProperty(document, "startViewTransition", previous);
      else Reflect.deleteProperty(document, "startViewTransition");
    };
    return { start, capture: () => { update(); ready(); }, finish };
  }

  function changeSystemTheme(dark: boolean) {
    act(() => {
      systemDark = dark;
      mediaEvents.dispatchEvent(new Event("change"));
    });
  }

  function notifyStorageChange(key: string | null = "nanobot-webui.theme") {
    act(() => window.dispatchEvent(new StorageEvent("storage", { key })));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    systemDark = false;
    mediaEvents = new EventTarget();
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      get matches() { return query === "(prefers-color-scheme: dark)" && systemDark; },
      addEventListener: mediaEvents.addEventListener.bind(mediaEvents),
      removeEventListener: mediaEvents.removeEventListener.bind(mediaEvents),
    })));
    localStorage.removeItem("nanobot-webui.theme");
    document.documentElement.classList.remove("dark");

    const themeColor = document.createElement("meta");
    themeColor.name = "theme-color";
    themeColor.content = "#ffffff";
    themeColor.dataset.themeColorLight = "#ffffff";
    themeColor.dataset.themeColorDark = "#303030";
    document.head.append(themeColor);
  });

  afterEach(() => {
    cleanup();
    restoreNativeTransition?.();
    restoreNativeTransition = undefined;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.themeTransition;
    document.querySelector('meta[name="theme-color"]')?.remove();
    document.documentElement.classList.remove("dark");
    localStorage.removeItem("nanobot-webui.theme");
  });

  function resetThemeState() {
    cleanup();
    restoreNativeTransition?.();
    restoreNativeTransition = undefined;
    vi.clearAllTimers();
    vi.restoreAllMocks();
    delete document.documentElement.dataset.themeTransition;
    delete document.documentElement.dataset.themeSnapshot;
    document.documentElement.classList.remove("dark");
    localStorage.removeItem("nanobot-webui.theme");
    systemDark = false;
    mediaEvents = new EventTarget();
    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (themeColor) themeColor.content = "#ffffff";
  }

  it("syncs browser chrome, preserves saved explicit choices, and toggles resolved system themes", () => {
    localStorage.setItem("nanobot-webui.theme", "dark");
    const first = renderHook(useTheme);
    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    expect(document.documentElement).toHaveClass("dark");
    expect(themeColor?.content).toBe("#303030");

    act(() => first.result.current.setTheme("light"));
    expect(document.documentElement).not.toHaveClass("dark");
    expect(themeColor?.content).toBe("#ffffff");
    expect(localStorage.getItem("nanobot-webui.theme")).toBe("light");
    expect(first.result.current.preference).toBe("light");

    for (const saved of ["light", "dark"] as const) {
      resetThemeState();
      systemDark = saved === "light";
      localStorage.setItem("nanobot-webui.theme", saved);
      const { result } = renderHook(useTheme);
      expect(result.current.preference, saved).toBe(saved);
      expect(result.current.theme, saved).toBe(saved);
      expect(localStorage.getItem("nanobot-webui.theme"), saved).toBe(saved);
    }

    for (const dark of [false, true]) {
      resetThemeState();
      systemDark = dark;
      const { result } = renderHook(useTheme);
      const selected = dark ? "light" : "dark";

      act(() => result.current.toggle());
      expect(result.current.preference, `dark=${dark}`).toBe(selected);
      expect(result.current.theme, `dark=${dark}`).toBe(selected);
      expect(localStorage.getItem("nanobot-webui.theme"), `dark=${dark}`).toBe(selected);

      changeSystemTheme(!dark);
      changeSystemTheme(dark);
      expect(result.current.theme, `dark=${dark}`).toBe(selected);

      act(() => vi.advanceTimersByTime(600));
      act(() => result.current.toggle());
      expect(result.current.preference, `dark=${dark}`).toBe(dark ? "dark" : "light");
      expect(result.current.theme, `dark=${dark}`).toBe(dark ? "dark" : "light");
    }
  });

  it("defaults to system, follows live OS changes, restores saved system mode, and resumes after explicit mode", () => {
    const first = renderHook(useTheme);
    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    expect(first.result.current.preference).toBe("system");
    expect(first.result.current.theme).toBe("light");

    changeSystemTheme(true);
    expect(first.result.current.preference).toBe("system");
    expect(first.result.current.theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(themeColor?.content).toBe("#303030");

    changeSystemTheme(false);
    expect(first.result.current.theme).toBe("light");
    expect(document.documentElement).not.toHaveClass("dark");
    expect(themeColor?.content).toBe("#ffffff");
    expect(localStorage.getItem("nanobot-webui.theme")).toBeNull();

    resetThemeState();
    localStorage.setItem("nanobot-webui.theme", "system");
    systemDark = true;
    const restored = renderHook(useTheme);
    expect(restored.result.current.preference).toBe("system");
    expect(restored.result.current.theme).toBe("dark");
    changeSystemTheme(false);
    expect(restored.result.current.theme).toBe("light");
    expect(localStorage.getItem("nanobot-webui.theme")).toBe("system");

    resetThemeState();
    const explicit = renderHook(useTheme);
    act(() => explicit.result.current.setTheme("light"));
    changeSystemTheme(true);
    expect(explicit.result.current.preference).toBe("light");
    expect(explicit.result.current.theme).toBe("light");
    expect(document.documentElement).not.toHaveClass("dark");

    act(() => explicit.result.current.setTheme("system"));
    expect(explicit.result.current.preference).toBe("system");
    expect(explicit.result.current.theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(localStorage.getItem("nanobot-webui.theme")).toBe("system");
  });

  it("synchronizes cross-tab storage events and degrades safely on invalid or blocked storage", () => {
    const { result } = renderHook(useTheme);
    const write = vi.spyOn(Storage.prototype, "setItem");
    localStorage.setItem("nanobot-webui.theme", "dark");
    write.mockClear();

    notifyStorageChange("nanobot.locale");
    expect(result.current.preference).toBe("system");
    notifyStorageChange();
    expect(result.current.preference).toBe("dark");
    expect(result.current.theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(write).not.toHaveBeenCalled();

    localStorage.removeItem("nanobot-webui.theme");
    notifyStorageChange();
    expect(result.current.preference).toBe("system");
    expect(result.current.theme).toBe("light");

    localStorage.setItem("nanobot-webui.theme", "dark");
    notifyStorageChange();
    localStorage.clear();
    write.mockClear();
    notifyStorageChange(null);
    expect(result.current.preference).toBe("system");
    expect(result.current.theme).toBe("light");
    expect(write).not.toHaveBeenCalled();

    resetThemeState();
    systemDark = true;
    localStorage.setItem("nanobot-webui.theme", "invalid");
    const invalid = renderHook(useTheme);
    expect(invalid.result.current.preference).toBe("system");
    expect(invalid.result.current.theme).toBe("dark");

    resetThemeState();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("Storage blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage blocked"); });
    const blocked = renderHook(useTheme);
    expect(blocked.result.current.preference).toBe("system");
    act(() => blocked.result.current.setTheme("dark"));
    expect(blocked.result.current.preference).toBe("dark");
    expect(blocked.result.current.theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
  });

  it("handles same-palette system transitions, rapid reversal debounce, and unmount cleanup", () => {
    systemDark = true;
    localStorage.setItem("nanobot-webui.theme", "light");
    const samePalette = renderHook(useTheme);
    act(() => samePalette.result.current.setTheme("dark"));
    expect(document.documentElement).toHaveAttribute("data-theme-transition", "dark");
    act(() => samePalette.result.current.setTheme("system"));
    expect(samePalette.result.current.preference).toBe("system");
    expect(samePalette.result.current.theme).toBe("dark");
    expect(localStorage.getItem("nanobot-webui.theme")).toBe("system");
    changeSystemTheme(false);
    expect(samePalette.result.current.theme).toBe("light");
    expect(localStorage.getItem("nanobot-webui.theme")).toBe("system");
    act(() => vi.advanceTimersByTime(600));
    expect(document.documentElement).not.toHaveAttribute("data-theme-transition");
    expect(samePalette.result.current.theme).toBe("light");

    resetThemeState();
    localStorage.setItem("nanobot-webui.theme", "light");
    const rapid = renderHook(useTheme);
    expect(document.documentElement).not.toHaveAttribute("data-theme-transition");

    act(() => rapid.result.current.toggle());
    expect(rapid.result.current.theme).toBe("dark");
    expect(document.documentElement).toHaveAttribute("data-theme-transition", "dark");
    act(() => {
      rapid.result.current.toggle();
      rapid.result.current.setTheme("light");
      vi.advanceTimersByTime(599);
    });
    act(() => rapid.result.current.toggle());
    expect(rapid.result.current.theme).toBe("dark");
    expect(localStorage.getItem("nanobot-webui.theme")).toBe("dark");

    act(() => vi.advanceTimersByTime(1));
    expect(document.documentElement).not.toHaveAttribute("data-theme-transition");
    act(() => vi.advanceTimersByTime(600));
    expect(rapid.result.current.theme).toBe("dark");
    act(() => rapid.result.current.toggle());
    expect(rapid.result.current.theme).toBe("light");
    expect(localStorage.getItem("nanobot-webui.theme")).toBe("light");

    resetThemeState();
    const owned = renderHook(useTheme);
    act(() => owned.result.current.toggle());
    expect(document.documentElement).toHaveAttribute("data-theme-transition");
    owned.unmount();
    expect(document.documentElement).not.toHaveAttribute("data-theme-transition");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves same-palette system choices and newer cross-tab updates during pending native view transitions", async () => {
    systemDark = true;
    localStorage.setItem("nanobot-webui.theme", "light");
    const firstNative = deferNativeCapture();
    const first = renderHook(useTheme);

    act(() => first.result.current.setTheme("dark"));
    expect(firstNative.start).toHaveBeenCalledOnce();
    expect(localStorage.getItem("nanobot-webui.theme")).toBe("dark");
    act(() => first.result.current.setTheme("light"));
    expect(localStorage.getItem("nanobot-webui.theme")).toBe("dark");
    act(() => first.result.current.setTheme("system"));
    expect(localStorage.getItem("nanobot-webui.theme")).toBe("system");
    act(() => firstNative.capture());
    expect(first.result.current.preference).toBe("system");
    expect(first.result.current.theme).toBe("dark");

    changeSystemTheme(false);
    expect(first.result.current.theme).toBe("light");
    expect(localStorage.getItem("nanobot-webui.theme")).toBe("system");
    await act(async () => firstNative.finish());
    act(() => vi.advanceTimersByTime(600));
    expect(document.documentElement).not.toHaveAttribute("data-theme-snapshot");
    expect(document.documentElement).not.toHaveAttribute("data-theme-transition");

    resetThemeState();
    localStorage.setItem("nanobot-webui.theme", "light");
    const secondNative = deferNativeCapture();
    const second = renderHook(useTheme);
    act(() => second.result.current.setTheme("dark"));
    const write = vi.spyOn(Storage.prototype, "setItem");
    localStorage.removeItem("nanobot-webui.theme");
    notifyStorageChange();
    act(() => secondNative.capture());

    expect(second.result.current.preference).toBe("system");
    expect(second.result.current.theme).toBe("light");
    expect(document.documentElement).not.toHaveClass("dark");
    expect(write).not.toHaveBeenCalled();
    await act(async () => secondNative.finish());
    act(() => vi.advanceTimersByTime(600));
    expect(document.documentElement).not.toHaveAttribute("data-theme-snapshot");
  });
});
