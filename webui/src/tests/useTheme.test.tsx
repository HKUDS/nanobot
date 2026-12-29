import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postcss from "postcss";
import { act, cleanup, renderHook, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useTheme } from "@/hooks/useTheme";
import { useDeferredTitleRefresh } from "@/hooks/useDeferredTitleRefresh";
import type { ChatSummary, ActiveDialogueRow, InboundEvent, Outbound } from "@/lib/types";
import { __clearLogoFallbackCacheForTests, useLogoFallback } from "@/hooks/useLogoFallback";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { useQueuedPrompt } from "@/components/thread/useQueuedPrompt";
import { RECENT_CONVERSATION_MS, RECENT_VIEW_MS, useActiveDialogues, useDialogueFeed, type TemporaryDialogue } from "@/hooks/use-active-dialogues";
import * as api from "@/lib/api";
import { NanobotClient } from "@/lib/nanobot-client";
import { useSessionAutomationCounts } from "@/hooks/useSessionAutomationCounts";
import { Component, createRef, forwardRef, Suspense, useImperativeHandle, useState, type ReactNode } from "react";
import { lazyForwardRefWithPreload, lazyWithPreload } from "@/lib/lazy-with-preload";
import { HOST_BRIDGE, isLocalShellOrigin, readHostAnchor } from "@/components/remote/host-bridge";
import { useSidebarHostBridge } from "@/components/remote/useSidebarHostBridge";
import type { HostFrame } from "@/components/remote/useHostSessions";
import { HostCompatibilityDialog } from "@/components/remote/HostCompatibilityDialog";
import i18n, { loadAllLocaleResources } from "@/i18n";
import type { RemoteProfile } from "@/lib/remote-instances";

describe("useTheme", () => {
  describe("useTheme", () => {
    let systemDark = false;
    let reducedMotion = false;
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
      reducedMotion = false;
      mediaEvents = new EventTarget();
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        get matches() {
          if (query === "(prefers-color-scheme: dark)") return systemDark;
          if (query === "(prefers-reduced-motion: reduce)") return reducedMotion;
          return false;
        },
        addEventListener: mediaEvents.addEventListener.bind(mediaEvents),
        removeEventListener: mediaEvents.removeEventListener.bind(mediaEvents),
      })));
      localStorage.removeItem("nanobot-webui.theme");
      document.documentElement.classList.remove("dark");

      const themeColor = document.createElement("meta");
      themeColor.name = "theme-color";
      themeColor.content = "#fbfaf9";
      themeColor.dataset.themeColorLight = "#fbfaf9";
      themeColor.dataset.themeColorDark = "#1f1f1f";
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
      delete document.documentElement.dataset.themeSnapshot;
      delete document.documentElement.dataset.themeFade;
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
      delete document.documentElement.dataset.themeFade;
      document.documentElement.classList.remove("dark");
      localStorage.removeItem("nanobot-webui.theme");
      systemDark = false;
      reducedMotion = false;
      mediaEvents = new EventTarget();
      const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (themeColor) themeColor.content = "#fbfaf9";
    }

    it("syncs browser chrome, preserves saved explicit choices, and toggles resolved system themes", () => {
      localStorage.setItem("nanobot-webui.theme", "dark");
      const first = renderHook(useTheme);
      const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      expect(document.documentElement).toHaveClass("dark");
      expect(themeColor?.content).toBe("#1f1f1f");

      act(() => first.result.current.setTheme("light"));
      expect(document.documentElement).not.toHaveClass("dark");
      expect(themeColor?.content).toBe("#fbfaf9");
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
      expect(themeColor?.content).toBe("#1f1f1f");

      changeSystemTheme(false);
      expect(first.result.current.theme).toBe("light");
      expect(document.documentElement).not.toHaveClass("dark");
      expect(themeColor?.content).toBe("#fbfaf9");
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

    it("switches themes synchronously without themeFade or transitions under prefers-reduced-motion", () => {
      reducedMotion = true;
      const native = deferNativeCapture();
      const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      const { result } = renderHook(useTheme);

      act(() => result.current.setTheme("dark"));
      expect(native.start).not.toHaveBeenCalled();
      expect(result.current.theme).toBe("dark");
      expect(result.current.preference).toBe("dark");
      expect(document.documentElement).toHaveClass("dark");
      expect(themeColor?.content).toBe("#1f1f1f");
      expect(document.documentElement).not.toHaveAttribute("data-theme-fade");
      expect(document.documentElement).not.toHaveAttribute("data-theme-snapshot");
      expect(document.documentElement).not.toHaveAttribute("data-theme-transition");
      expect(vi.getTimerCount()).toBe(0);
      expect(localStorage.getItem("nanobot-webui.theme")).toBe("dark");

      // Immediate reversal works without waiting for a 600ms transition timer.
      act(() => result.current.toggle());
      expect(result.current.theme).toBe("light");
      expect(document.documentElement).not.toHaveClass("dark");
      expect(themeColor?.content).toBe("#fbfaf9");
      expect(document.documentElement).not.toHaveAttribute("data-theme-fade");
      expect(document.documentElement).not.toHaveAttribute("data-theme-transition");
      expect(localStorage.getItem("nanobot-webui.theme")).toBe("light");

      // Same-palette preference change under reduced motion persists cleanly.
      act(() => result.current.setTheme("system"));
      expect(result.current.preference).toBe("system");
      expect(result.current.theme).toBe("light");
      expect(localStorage.getItem("nanobot-webui.theme")).toBe("system");

      // Toggling reduced motion mid-fallback-fade clears pending fade/timer state and switches immediately.
      resetThemeState();
      const fallback = renderHook(useTheme);
      act(() => fallback.result.current.setTheme("dark"));
      expect(document.documentElement).toHaveAttribute("data-theme-fade", "dark");
      expect(document.documentElement).toHaveAttribute("data-theme-transition", "dark");
      reducedMotion = true;
      act(() => fallback.result.current.setTheme("light"));
      expect(document.documentElement).not.toHaveClass("dark");
      expect(document.documentElement).not.toHaveAttribute("data-theme-fade");
      expect(document.documentElement).not.toHaveAttribute("data-theme-transition");
      expect(vi.getTimerCount()).toBe(0);

      // theme-transition.css also disables fade and view-transition rules under prefers-reduced-motion: reduce.
      const css = postcss.parse(readFileSync(resolve(process.cwd(), "src/hooks/theme-transition.css"), "utf8"));
      let disabledVars = false;
      let disabledSurfaceTransitions = false;
      let disabledViewTransitions = false;
      css.walkRules((rule) => {
        if (
          rule.parent?.type !== "atrule"
          || rule.parent.name !== "media"
          || !rule.parent.params.includes("prefers-reduced-motion: reduce")
        ) {
          return;
        }
        if (rule.selector === ":root[data-theme-fade]") {
          expect(rule.nodes).toContainEqual(expect.objectContaining({ prop: "--theme-paint-duration", value: "0s" }));
          expect(rule.nodes).toContainEqual(expect.objectContaining({ prop: "--theme-ink-delay", value: "0s" }));
          expect(rule.nodes).toContainEqual(expect.objectContaining({ prop: "--theme-paint-transition", value: "none" }));
          expect(rule.nodes).toContainEqual(expect.objectContaining({ prop: "--theme-ink-transition", value: "none" }));
          disabledVars = true;
        }
        if (
          rule.selector.includes(":root[data-theme-fade] [data-theme-surface]")
          && rule.selector.includes(":root[data-theme-fade] [data-theme-ink]")
        ) {
          expect(rule.nodes).toContainEqual(expect.objectContaining({ prop: "transition", value: "none" }));
          disabledSurfaceTransitions = true;
        }
        if (
          rule.selector.includes("::view-transition-old(root)")
          && rule.selector.includes("::view-transition-new(root)")
        ) {
          expect(rule.nodes).toContainEqual(expect.objectContaining({ prop: "animation", value: "none" }));
          disabledViewTransitions = true;
        }
      });
      expect(disabledVars).toBe(true);
      expect(disabledSurfaceTransitions).toBe(true);
      expect(disabledViewTransitions).toBe(true);
    });
  });
});

describe("useDeferredTitleRefresh", () => {
  function session(overrides: Partial<ChatSummary> = {}): ChatSummary {
    return {
      key: "websocket:chat-a",
      channel: "websocket",
      chatId: "chat-a",
      createdAt: null,
      updatedAt: null,
      title: "",
      preview: "First user message",
      ...overrides,
    };
  }

  describe("useDeferredTitleRefresh", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("retries refreshing untitled sessions after turn_end", () => {
      const refresh = vi.fn().mockResolvedValue(undefined);
      const { result } = renderHook(() =>
        useDeferredTitleRefresh(session(), refresh, [100, 300]),
      );

      act(() => {
        result.current();
      });

      expect(refresh).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(refresh).toHaveBeenCalledTimes(2);

      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(refresh).toHaveBeenCalledTimes(3);
    });

    it("stops pending retries once a generated title arrives", () => {
      const refresh = vi.fn().mockResolvedValue(undefined);
      const { result, rerender } = renderHook(
        ({ activeSession }) =>
          useDeferredTitleRefresh(activeSession, refresh, [100, 300]),
        { initialProps: { activeSession: session() } },
      );

      act(() => {
        result.current();
      });
      rerender({ activeSession: session({ title: "Generated title" }) });

      act(() => {
        vi.advanceTimersByTime(300);
      });

      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("does not retry when the active session already has a title", () => {
      const refresh = vi.fn().mockResolvedValue(undefined);
      const { result } = renderHook(() =>
        useDeferredTitleRefresh(session({ title: "Existing title" }), refresh, [100]),
      );

      act(() => {
        result.current();
        vi.advanceTimersByTime(100);
      });

      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("clears pending retries when the active chat changes", () => {
      const refresh = vi.fn().mockResolvedValue(undefined);
      const { result, rerender } = renderHook(
        ({ activeSession }) =>
          useDeferredTitleRefresh(activeSession, refresh, [100]),
        { initialProps: { activeSession: session() } },
      );

      act(() => {
        result.current();
      });
      rerender({
        activeSession: session({
          key: "websocket:chat-b",
          chatId: "chat-b",
        }),
      });

      act(() => {
        vi.advanceTimersByTime(100);
      });

      expect(refresh).toHaveBeenCalledTimes(1);
    });
  });
});

describe("useLogoFallback", () => {
  function TestLogo({ urls }: { urls: string[] }) {
    const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(urls);
    if (!logoUrl) return <span>No logo</span>;
    return (
      <>
        <span>{logoLoaded ? "Loaded" : "Loading"}</span>
        <img src={logoUrl} alt="Logo" onLoad={onLogoLoad} onError={onLogoError} />
      </>
    );
  }

  describe("useLogoFallback", () => {
    afterEach(() => {
      __clearLogoFallbackCacheForTests();
    });

    it("remembers failed and loaded logo candidates across remounts", () => {
      const urls = [
        "https://bad.example/favicon.ico",
        "https://good.example/favicon.ico",
      ];
      const first = render(<TestLogo urls={urls} />);

      expect(screen.getByRole("img", { name: "Logo" })).toHaveAttribute("src", urls[0]);
      expect(screen.getByText("Loading")).toBeInTheDocument();

      fireEvent.error(screen.getByRole("img", { name: "Logo" }));
      expect(screen.getByRole("img", { name: "Logo" })).toHaveAttribute("src", urls[1]);

      fireEvent.load(screen.getByRole("img", { name: "Logo" }));
      expect(screen.getByText("Loaded")).toBeInTheDocument();
      first.unmount();
      render(<TestLogo urls={urls} />);

      expect(screen.getByRole("img", { name: "Logo" })).toHaveAttribute("src", urls[1]);
      expect(screen.getByText("Loaded")).toBeInTheDocument();
    });

    it("returns no logo once every candidate failed", () => {
      const urls = ["https://bad.example/favicon.ico"];
      render(<TestLogo urls={urls} />);

      fireEvent.error(screen.getByRole("img", { name: "Logo" }));

      expect(screen.getByText("No logo")).toBeInTheDocument();
    });

    it("does not treat a different provider's image as already loaded", () => {
      const view = render(<TestLogo urls={["/first.svg"]} />);
      fireEvent.load(screen.getByRole("img"));
      expect(screen.getByText("Loaded")).toBeInTheDocument();
      view.rerender(<TestLogo urls={["/second.svg"]} />);
      expect(screen.getByRole("img")).toHaveAttribute("src", "/second.svg");
      expect(screen.getByText("Loading")).toBeInTheDocument();
    });

    it("invalidates a previously loaded candidate if it later fails", () => {
      const urls = ["/first.svg", "/second.svg"];
      const view = render(<TestLogo urls={urls} />);
      fireEvent.load(screen.getByRole("img"));
      fireEvent.error(screen.getByRole("img"));
      expect(screen.getByText("Loading")).toBeInTheDocument();
      view.unmount();
      render(<TestLogo urls={urls} />);
      expect(screen.getByRole("img")).toHaveAttribute("src", "/second.svg");
      expect(screen.getByText("Loading")).toBeInTheDocument();
    });
  });
});

describe("usePageVisibility", () => {
  describe("usePageVisibility", () => {
    it("tracks visibility changes so background work can pause and resume", () => {
      const original = Object.getOwnPropertyDescriptor(document, "visibilityState");
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });

      const { result, unmount } = renderHook(usePageVisibility);
      try {
        expect(result.current).toBe(false);

        act(() => {
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            value: "visible",
          });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        expect(result.current).toBe(true);
      } finally {
        unmount();
        if (original) {
          Object.defineProperty(document, "visibilityState", original);
        } else {
          Reflect.deleteProperty(document, "visibilityState");
        }
      }
    });
  });
});

describe("use-active-dialogues", () => {
  class Socket {
    readyState = 0;
    sent: Outbound[] = [];
    onopen?: () => void;
    onmessage?: (e: MessageEvent) => void;
    send(data: string) { this.sent.push(JSON.parse(data)); }
    open() { this.readyState = 1; this.onopen?.(); }
    close() { this.readyState = 3; }
    receive(event: InboundEvent) { this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) })); }
    get intents() { return this.sent.filter(f => f.type === "update_active_dialogue"); }
  }

  const stored = () => [sessionStorage, localStorage].map(store =>
    Array.from({ length: store.length }, (_, i) => [store.key(i), store.getItem(store.key(i)!)]));
  const clients: NanobotClient[] = [];
  function host() {
    let socket: Socket;
    const client = new NanobotClient({ url: "ws://test", reconnect: false,
      socketFactory: () => (socket = new Socket()) as unknown as WebSocket });
    clients.push(client);
    function connect() { client.connect(); socket.open(); }
    connect();
    return { client, get socket() { return socket; }, connect };
  }
  const key = (id: string) => `websocket:${id}`;
  const row = (id: string, sequence: number, fields: Partial<ActiveDialogueRow> = {}): ActiveDialogueRow => ({
    key: key(id), sequence, viewed_until_ms: 0, active_until_ms: 0,
    queued: false, unread: false, running: false, recovery: false, pinned: false, ...fields,
  });
  function broadcastTo(...hosts: ReturnType<typeof host>[]) {
    return (...rows: ActiveDialogueRow[]) => act(() => {
      for (const { socket } of hosts) socket.receive({ event: "active_dialogues", rows });
    });
  }
  function candidate(id: string): TemporaryDialogue {
    return { title: `Topic ${id}`, attention: "idle", session: { key: key(id), channel: "websocket", chatId: id,
      preview: "", createdAt: null, updatedAt: null } };
  }
  function catalog(...ids: string[]) {
    return new Map(ids.map(id => [key(id), { ...candidate(id), project: { id: "p", key: "p", name: "Project", path: "p", isGeneral: false } }]));
  }
  const empty = new Set<string>();
  function mount(client: NanobotClient, initialProps: Omit<Parameters<typeof useActiveDialogues>[1], "feed">) {
    return renderHook(props => {
      const feed = useDialogueFeed(client);
      const rows = useActiveDialogues(client, { ...props, feed });
      return { rows, recordView: feed.recordView, togglePin: feed.togglePin, keys: rows.map(r => r.key) };
    }, { initialProps });
  }
  const initial = { temporary: [], archived: empty, deleting: empty, updatedChatIds: empty, visible: empty, catalog: catalog() };
  afterEach(() => { cleanup(); for (const c of clients.splice(0)) c.close(); localStorage.clear(); sessionStorage.clear(); vi.useRealTimers(); });

  it("uses the same durable admissions on two clients, interleaving private activity only on its origin", () => {
    const a = host(), b = host();
    const local = { ...initial, temporary: [candidate("private")], catalog: catalog("a", "b") };
    const left = mount(a.client, local), right = mount(b.client, initial);
    const broadcast = broadcastTo(a, b);
    expect(a.socket.sent).toContainEqual({ type: "get_active_dialogues" });
    expect(b.socket.sent).toContainEqual({ type: "get_active_dialogues" });
    const first = row("a", 1, { running: true });
    broadcast(first);
    act(() => left.result.current.recordView(key("private"), true));
    act(() => right.result.current.recordView(key("b"), false));
    expect(b.socket.intents).toEqual([{ type: "update_active_dialogue", key: key("b"), viewed: true, unread: false }]);
    const second = row("b", 2, { viewed_until_ms: Date.now() + RECENT_VIEW_MS });
    broadcast(first, second);
    expect(left.result.current.keys).toEqual([key("a"), key("private"), key("b")]);
    expect(right.result.current.keys).toEqual([key("a"), key("b")]);

    left.rerender({ ...local, deleting: new Set([key("a")]), catalog: catalog("b") });
    expect(left.result.current.keys).toEqual([key("private"), key("b")]);
    const recovering = { ...second, recovery: true };
    broadcast(first, recovering);
    left.rerender(local);
    right.rerender({ ...initial, catalog: catalog("b", "a") });
    expect(left.result.current.rows.map(r => r.title)).toEqual(["Topic a", "Topic private", "Topic b"]);
    expect(right.result.current.rows[1]).toMatchObject({ title: "Topic b", projectName: "Project", reason: "recovery" });
    broadcast(recovering);
    expect(left.result.current.keys).toEqual([key("private"), key("b")]);
    broadcast(recovering, { ...first, sequence: 3 });
    expect(left.result.current.keys).toEqual([key("private"), key("b"), key("a")]);
    expect(right.result.current.keys).toEqual([key("b"), key("a")]);
    expect(a.socket.intents).toEqual([]);
    expect(b.socket.intents).toHaveLength(1);
  });

  it("preserves running and unread signals independently of the row's displayed reason", () => {
    const a = host();
    const shell = mount(a.client, { ...initial, catalog: catalog("work") });
    const broadcast = broadcastTo(a);
    broadcast(row("work", 1, { running: true, recovery: true, unread: true }));
    expect(shell.result.current.rows[0]).toMatchObject({ reason: "recovery", running: true, unread: true });
    broadcast(row("work", 1, { queued: true, unread: true }));
    expect(shell.result.current.rows[0]).toMatchObject({ reason: "queued", running: false, unread: true });
    broadcast(row("work", 1, { viewed_until_ms: Date.now() + RECENT_VIEW_MS }));
    expect(shell.result.current.rows[0]).toMatchObject({ reason: "viewed", running: false, unread: false });
  });

  it("clears a visible pane once without renewing, and an already-unread peer doesn't reassert it", () => {
    const a = host(), b = host();
    const active = { ...initial, visible: new Set([key("news")]), catalog: catalog("news", "other") };
    const inactive = { ...initial, catalog: catalog("news", "other") };
    const left = mount(a.client, active), right = mount(b.client, inactive);
    const broadcast = broadcastTo(a, b);
    broadcast();
    const unread = new Set(["news"]);
    right.rerender({ ...inactive, updatedChatIds: unread });
    const news = row("news", 6, { unread: true });
    broadcast(news);
    const clear = { type: "update_active_dialogue", key: news.key, unread: false };
    expect(a.socket.intents).toEqual([clear]);
    for (let i = 0; i < 4; i++) left.rerender({ ...active, catalog: catalog("other", "news") });
    broadcast();
    right.rerender({ ...inactive, updatedChatIds: new Set(unread) });
    expect(b.socket.intents).toEqual([{ ...clear, unread: true }]);
    expect(a.socket.intents).toEqual([clear]);

    left.unmount();
    const restored = mount(a.client, { ...active, catalog: catalog() });
    broadcast(row("other", 8, { queued: true }));
    expect(restored.result.current.keys).toEqual([key("other")]);
    expect(a.socket.intents).toEqual([clear]);
  });

  it("expires the active and viewed reasons separately, and uses the new snapshot on reconnect", () => {
    vi.useFakeTimers();
    const a = host();
    const shell = mount(a.client, initial);
    const broadcast = broadcastTo(a);
    broadcast(row("a", 1, { active_until_ms: Date.now() + 250, viewed_until_ms: Date.now() + 500 }));
    expect(shell.result.current.rows.map(r => r.reason)).toEqual(["recent"]);
    act(() => vi.advanceTimersByTime(250));
    expect(shell.result.current.rows.map(r => r.reason)).toEqual(["viewed"]);
    act(() => vi.advanceTimersByTime(250));
    expect(shell.result.current.keys).toEqual([]);
    act(() => { a.client.close(); a.connect(); });
    expect(a.socket.sent).toContainEqual({ type: "get_active_dialogues" });
    broadcast(row("new", 2, { unread: true }));
    expect(shell.result.current.rows.map(r => r.reason)).toEqual(["updated"]);
    expect(a.socket.intents).toEqual([]);
  });

  it.each([false, true])("publishes only real durable composer queue edges, temporary=%s", temporary => {
    const a = host();
    const local = temporary ? { ...initial, temporary: [candidate("away")] } : { ...initial, catalog: catalog("away") };
    const shell = mount(a.client, local);
    const broadcast = broadcastTo(a);
    const before = stored();
    const composer = renderHook(() => useQueuedPrompt(temporary ? null : "away", { isStreaming: true, activeTurnId: "turn" },
      { disabled: false, onSend: vi.fn(), validate: () => true, onSendAttempt: vi.fn() }, temporary ? "away" : undefined));
    act(() => { composer.result.current.enqueue(composer.result.current.collect({ text: "follow up" })); });
    const intent = { type: "update_active_dialogue", key: key("away"), queued: true };
    if (temporary) expect(a.socket.intents).toEqual([]);
    else {
      expect(a.socket.intents).toEqual([intent]);
      broadcast(row("away", 1, { queued: true }));
    }
    expect(shell.result.current.rows.map(r => r.reason)).toEqual(["queued"]);
    shell.rerender({ ...local, catalog: catalog() });
    act(() => composer.result.current.clear());
    if (temporary) expect(stored()).toEqual(before);
    else broadcast();
    expect(shell.result.current.rows).toEqual([]);
    expect(a.socket.intents).toEqual(temporary ? [] : [intent, { ...intent, queued: false }]);
  });

  it("reports channel unread and queue edges under the catalog key, even when the notice arrives first", async () => {
    const a = host();
    const id = "channel.dG9waWM", key = "telegram:123:topic:5";
    const item = catalog(id).values().next().value!;
    const session = { ...item.session, key, kind: "channel" as const, channel: "telegram" };
    const shell = mount(a.client, initial);
    const updatedChatIds = new Set([id]);
    shell.rerender({ ...initial, updatedChatIds });
    expect(a.socket.intents).toEqual([]);
    const list = vi.spyOn(api, "listSessions").mockResolvedValueOnce([session]).mockResolvedValue([]);
    const unsubscribe = a.client.sessionCatalog.subscribe("token", false, () => {});
    await act(async () => {});
    shell.rerender({ ...initial, catalog: new Map([[key, { ...item, session }]]), updatedChatIds });
    const composer = renderHook(() => useQueuedPrompt(id, { isStreaming: true, activeTurnId: "turn" },
      { disabled: false, onSend: vi.fn(), validate: () => true, onSendAttempt: vi.fn() }));
    act(() => { composer.result.current.enqueue(composer.result.current.collect({ text: "follow up" })); });
    await a.client.sessionCatalog.refresh();
    unsubscribe();
    list.mockRestore();
    shell.rerender(initial);
    act(() => composer.result.current.clear());
    expect(a.socket.intents).toEqual([
      { type: "update_active_dialogue", key, unread: true },
      { type: "update_active_dialogue", key, queued: true },
      { type: "update_active_dialogue", key, queued: false },
    ]);
  });

  it("counts a private live turn completion and expires it without any shared state or storage", async () => {
    vi.useFakeTimers();
    const a = host();
    const shell = mount(a.client, { ...initial, temporary: [candidate("private")] });
    const before = stored();
    const created = a.client.newTemporaryChat();
    const request = a.socket.sent.find(f => f.type === "new_temporary_chat")!;
    a.socket.receive({ event: "attached", chat_id: "private", temporary: true, request_id: request.request_id });
    await created;
    act(() => a.socket.receive({ event: "turn_end", chat_id: "private", turn_id: "t" }));
    expect(shell.result.current.rows.map(r => r.reason)).toEqual(["recent"]);
    act(() => vi.advanceTimersByTime(RECENT_CONVERSATION_MS));
    expect(shell.result.current.rows).toEqual([]);
    expect(a.socket.intents).toEqual([]);
    expect(stored()).toEqual(before);
  });

  it("keeps pinned durable topics alive past expiry above temporary chats and emits pin intents", async () => {
    vi.useFakeTimers();
    const a = host();
    const local = { ...initial, temporary: [candidate("private")], catalog: catalog("stay", "ttl", "late") };
    const shell = mount(a.client, local);
    const broadcast = broadcastTo(a);
    const created = a.client.newTemporaryChat();
    const request = a.socket.sent.find(f => f.type === "new_temporary_chat")!;
    a.socket.receive({ event: "attached", chat_id: "private", temporary: true, request_id: request.request_id });
    await created;

    const now = Date.now();
    broadcast(
      row("stay", 1, { viewed_until_ms: now + 500, pinned: false }),
      row("ttl", 2, { viewed_until_ms: now + 500, pinned: false }),
    );
    act(() => shell.result.current.recordView(key("private"), true));
    act(() => shell.result.current.togglePin(key("stay"), true));
    act(() => shell.result.current.togglePin(key("private"), true));
    expect(a.socket.intents).toEqual([{ type: "update_active_dialogue", key: key("stay"), pinned: true }]);
    expect(shell.result.current.rows.find(r => r.key === key("private"))?.pinnable).toBe(false);
    expect(shell.result.current.rows.find(r => r.key === key("stay"))?.pinnable).toBe(true);

    broadcast(
      row("stay", 1, { viewed_until_ms: now + 500, running: true, pinned: true }),
      row("ttl", 2, { viewed_until_ms: now + 500, pinned: false }),
      row("late", 3, { viewed_until_ms: now + 1000, pinned: false }),
    );
    expect(shell.result.current.keys).toEqual([key("stay"), key("ttl"), key("private"), key("late")]);
    expect(shell.result.current.rows[0]).toMatchObject({ key: key("stay"), reason: "running", pinned: true });

    broadcast(
      row("stay", 1, { viewed_until_ms: now + 500, pinned: true }),
      row("ttl", 2, { viewed_until_ms: now + 500, pinned: false }),
    );
    expect(shell.result.current.rows.map(r => [r.key, r.reason, r.pinned])).toEqual([
      [key("stay"), "pinned", true],
      [key("ttl"), "viewed", false],
      [key("private"), "viewed", false],
    ]);

    act(() => vi.advanceTimersByTime(RECENT_VIEW_MS + 1000));
    expect(shell.result.current.rows.map(r => [r.key, r.reason, r.pinned])).toEqual([
      [key("stay"), "pinned", true],
    ]);

    act(() => shell.result.current.togglePin(key("stay"), false));
    expect(a.socket.intents.at(-1)).toEqual({ type: "update_active_dialogue", key: key("stay"), pinned: false });
    broadcast();
    expect(shell.result.current.rows).toEqual([]);
  });

  it("uses localized fallback title instead of raw session key before catalog metadata resolves", () => {
    const a = host();
    const shell = mount(a.client, { ...initial, catalog: catalog(), fallbackTitle: "新话题" });
    broadcastTo(a)(row("unresolved-123", 1, { unread: true }));
    expect(shell.result.current.rows).toHaveLength(1);
    expect(shell.result.current.rows[0].key).toBe(key("unresolved-123"));
    expect(shell.result.current.rows[0].title).toBe("新话题");
    expect(shell.result.current.rows[0].title).not.toContain("websocket:");
  });
});

describe("use-session-automation-counts", () => {
  const getToken = () => "token";
  const transport = { requestMutation: vi.fn().mockResolvedValue({ jobs: [] }) };

  describe("useSessionAutomationCounts", () => {
    afterEach(() => { cleanup(); vi.restoreAllMocks(); });

    it("keeps the latest bindings if a job moves while the first read is pending", async () => {
      let finish!: (counts: ReadonlyMap<string, number>) => void;
      const fetch = vi.spyOn(api, "fetchSessionAutomationCounts")
        .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
        .mockResolvedValue(new Map([["websocket:new", 2]]));
      const { result } = renderHook(() => useSessionAutomationCounts(getToken, true));
      expect(result.current.counts).toBeNull();
      await act(async () => { await api.changeAutomationChat(transport, "job", { target_id: "new", revision: "old", message: "task" }); });
      await waitFor(() => expect(result.current.counts?.get("websocket:new")).toBe(2));
      expect(fetch.mock.calls[0][1].aborted).toBe(true);
      await act(async () => finish(new Map()));
      expect(result.current.counts?.get("websocket:new")).toBe(2);
    });

    it("invalidates a known zero on successful mutation, fails closed, and retries on focus", async () => {
      const fetch = vi.spyOn(api, "fetchSessionAutomationCounts").mockResolvedValueOnce(new Map())
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(new Map([["websocket:new", 1]]));
      const { result, rerender } = renderHook((enabled) => useSessionAutomationCounts(getToken, enabled), { initialProps: false });
      expect(fetch).not.toHaveBeenCalled();
      rerender(true);
      await waitFor(() => expect(result.current.counts?.size).toBe(0));
      await act(async () => {
        await api.changeAutomationChat(transport, "job", { target_id: "new", revision: "old", message: "task" });
      });
      expect(result.current.counts).toBeNull();
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(result.current.counts?.get("websocket:new")).toBe(1);
    });
  });
});

describe("lazy-with-preload", () => {
  class TestErrorBoundary extends Component<
    { children: ReactNode; fallback: (retry: () => void) => ReactNode },
    { hasError: boolean }
  > {
    state = { hasError: false };

    static getDerivedStateFromError() {
      return { hasError: true };
    }

    render() {
      if (this.state.hasError) {
        return this.props.fallback(() => this.setState({ hasError: false }));
      }
      return this.props.children;
    }
  }

  describe("lazyWithPreload", () => {
    it("renders preloaded components synchronously without showing the Suspense fallback", async () => {
      const Inner = ({ label }: { label: string }) => <div>{label}</div>;
      const loader = vi.fn(async () => ({ default: Inner }));
      const Preloadable = lazyWithPreload(loader);

      await Preloadable.preload();
      expect(loader).toHaveBeenCalledTimes(1);

      render(
        <Suspense fallback={<div>Loading fallback</div>}>
          <Preloadable label="Ready immediately" />
        </Suspense>,
      );

      expect(screen.getByText("Ready immediately")).toBeInTheDocument();
      expect(screen.queryByText("Loading fallback")).not.toBeInTheDocument();
    });

    it("keeps element identity stable across re-renders after non-preloaded async resolution", async () => {
      let mountCount = 0;
      const StatefulInner = ({ label }: { label: string }) => {
        const [instance] = useState(() => {
          mountCount += 1;
          return mountCount;
        });
        return <div>{`${label}#${instance}`}</div>;
      };

      let resolveLoad!: (mod: { default: typeof StatefulInner }) => void;
      const Preloadable = lazyWithPreload(
        () => new Promise<{ default: typeof StatefulInner }>((resolve) => { resolveLoad = resolve; }),
      );

      const { rerender } = render(
        <Suspense fallback={<div>Suspended</div>}>
          <Preloadable label="first" />
        </Suspense>,
      );
      expect(screen.getByText("Suspended")).toBeInTheDocument();

      await act(async () => {
        resolveLoad({ default: StatefulInner });
      });
      expect(screen.getByText("first#1")).toBeInTheDocument();

      rerender(
        <Suspense fallback={<div>Suspended</div>}>
          <Preloadable label="second" />
        </Suspense>,
      );
      expect(screen.getByText("second#1")).toBeInTheDocument();
      expect(mountCount).toBe(1);
    });

    it("allows a retry as soon as the error boundary commits, before any timers run", async () => {
      vi.useFakeTimers();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const Recovered = () => <div>Recovered view</div>;
        let shouldFail = true;
        const loader = vi.fn(async () => {
          if (shouldFail) throw new Error("Chunk load failed");
          return { default: Recovered };
        });
        const Preloadable = lazyWithPreload(loader);

        await act(async () => {
          render(
            <TestErrorBoundary fallback={(retry) => <button type="button" onClick={retry}>Retry load</button>}>
              <Suspense fallback={<div>Loading</div>}>
                <Preloadable />
              </Suspense>
            </TestErrorBoundary>,
          );
        });

        const retryButton = screen.getByRole("button", { name: "Retry load" });
        expect(loader).toHaveBeenCalledTimes(1);

        shouldFail = false;
        await act(async () => { fireEvent.click(retryButton); });
        expect(screen.getByText("Recovered view")).toBeInTheDocument();
        expect(loader).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
        errorSpy.mockRestore();
      }
    });

    it("forwards refs and recovers on retry in lazyForwardRefWithPreload", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        interface Handle {
          ping: () => string;
        }
        const RefTarget = forwardRef<Handle, { label: string }>(function RefTarget({ label }, ref) {
          useImperativeHandle(ref, () => ({ ping: () => `pong:${label}` }), [label]);
          return <div>{label}</div>;
        });

        let shouldFail = true;
        const loader = vi.fn(async () => {
          if (shouldFail) throw new Error("Network failure");
          return { default: RefTarget };
        });
        const PreloadableRef = lazyForwardRefWithPreload(loader);
        const ref = createRef<Handle>();

        render(
          <TestErrorBoundary
            fallback={(retry) => (
              <button type="button" onClick={retry}>
                Retry ref
              </button>
            )}
          >
            <Suspense fallback={<div>Loading ref</div>}>
              <PreloadableRef ref={ref} label="ok" />
            </Suspense>
          </TestErrorBoundary>,
        );

        const retryButton = await screen.findByRole("button", { name: "Retry ref" });
        expect(loader).toHaveBeenCalledTimes(1);
        shouldFail = false;
        fireEvent.click(retryButton);
        expect(await screen.findByText("ok")).toBeInTheDocument();
        expect(ref.current?.ping()).toBe("pong:ok");
        expect(loader).toHaveBeenCalledTimes(2);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });
});

describe("host-bridge", () => {
  const origin = "http://127.0.0.1:23456";
  const makeFrame = (id = "host-a"): HostFrame => ({
    connection: { id, name: "Team server", host: "private-ssh-alias", hostname: "team-host", config_path: "/private/config.json", gateway_id: "gateway-1", url: `${origin}/#/?bootstrapSecret=never-share-this` },
    loaded: true, offline: false, failures: 0,
  });
  const rect = { left: 60, top: 600, width: 120, height: 32 };
  function addFrame() {
    const node = document.createElement("iframe");
    Object.defineProperty(node, "contentWindow", { value: { postMessage: vi.fn() } });
    vi.spyOn(node, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 800, 800));
    return node;
  }
  function send(source: Window, data: Record<string, unknown>, from = origin) {
    act(() => { window.dispatchEvent(new MessageEvent("message", { source, origin: from, data: { channel: HOST_BRIDGE, ...data } })); });
  }
  function parentView(onReveal?: (id: string) => void) {
    const node = addFrame();
    const source = node.contentWindow!;
    const post = vi.spyOn(source, "postMessage").mockImplementation(() => {});
    const nodes = { current: new Map([["host-a", node]]) };
    const restore = vi.fn();
    const onManagementChange = vi.fn();
    const hook = renderHook(({ selectedId }) => useSidebarHostBridge([makeFrame()], selectedId, nodes, restore, {}, false, onManagementChange, onReveal), {
      initialProps: { selectedId: "host-a" as string | undefined },
    });
    send(source, { type: "hello" });
    const init = post.mock.calls[0][0] as Record<string, unknown>;
    return { ...hook, node, source, post, init, restore, onManagementChange };
  }
  function resetBridge() {
    cleanup();
    document.querySelectorAll("iframe").forEach((node) => node.remove());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
  afterEach(resetBridge);

  describe("sidebar host bridge", () => {
    it("verifies peer identity, avoids leaking secrets, and enforces active-frame, anchor, and focus rules", () => {
      const reveal = vi.fn();
      const { source, init, post, result, onManagementChange } = parentView(reveal);

      expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "init", name: "Team server", hostname: "team-host" }), origin);
      const json = JSON.stringify(init);
      expect(json).not.toContain("never-share-this");
      expect(json).not.toContain("config.json");
      expect(json).not.toContain("private-ssh-alias");
      expect(init).not.toHaveProperty("profiles");

      send(source, { type: "ready", nonce: "wrong" });
      send(source, { type: "ready", nonce: init.nonce }, "https://attacker.example");
      send(window, { type: "ready", nonce: init.nonce });
      expect(result.current.readyIds).toEqual([]);
      send(source, { type: "ready", nonce: init.nonce });
      expect(result.current.readyIds).toEqual(["host-a"]);

      send(source, { type: "open", nonce: init.nonce, anchor: { ...rect, top: NaN } });
      expect(result.current.anchor).toBeNull();
      expect(readHostAnchor({ ...rect, width: -1 })).toBeNull();
      expect(readHostAnchor({ ...rect, left: "0" })).toBeNull();

      send(source, { type: "open", nonce: init.nonce, anchor: rect });
      expect(result.current.anchor).toEqual({ ...rect, left: 70, top: 620 });

      act(() => result.current.focus("host-a"));
      expect(post).toHaveBeenLastCalledWith({ channel: HOST_BRIDGE, type: "focus", nonce: init.nonce }, origin);

      resetBridge();
      const inactive = parentView(reveal);
      send(inactive.source, { type: "open-management", nonce: inactive.init.nonce });
      expect(inactive.onManagementChange.mock.calls).toEqual([[true]]);
      for (const type of ["connect", "disconnect", "select", "navigate"]) {
        send(inactive.source, { type, nonce: inactive.init.nonce, id: "another-host", url: "https://attacker.example" });
      }
      expect(inactive.result.current.anchor).toBeNull();
      inactive.rerender({ selectedId: undefined });
      send(inactive.source, { type: "open-management", nonce: inactive.init.nonce });
      expect(inactive.onManagementChange).toHaveBeenCalledTimes(1);
      send(inactive.source, { type: "open", nonce: inactive.init.nonce, anchor: rect });
      expect(inactive.result.current.anchor).toBeNull();

      send(inactive.source, { type: "reveal-notification", nonce: "wrong" });
      send(window, { type: "reveal-notification", nonce: inactive.init.nonce });
      send(inactive.source, { type: "reveal-notification", nonce: inactive.init.nonce }, "https://attacker.example");
      expect(reveal).not.toHaveBeenCalled();
      send(inactive.source, { type: "reveal-notification", nonce: inactive.init.nonce, id: "another-host", url: "https://attacker.example" });
      expect(reveal).toHaveBeenCalledOnce();
      expect(reveal).toHaveBeenCalledWith("host-a");
      expect(onManagementChange).not.toHaveBeenCalled();
    });

    it("pins embedded mode to its loopback parent and rejects non-shell origins", () => {
      const parent = addFrame().contentWindow!;
      const post = vi.spyOn(parent, "postMessage").mockImplementation(() => {});
      vi.stubGlobal("parent", parent);
      const restore = vi.fn();
      const nodes = { current: new Map<string, HTMLIFrameElement>() };
      const { result } = renderHook(() => useSidebarHostBridge([], undefined, nodes, restore, {}));
      expect(post).toHaveBeenCalledWith({ channel: HOST_BRIDGE, type: "hello" }, "*");
      const nonce = crypto.randomUUID();
      const init = { type: "init", nonce, name: "Team server", hostname: "team-host" };
      send(parent, init, "https://attacker.example");
      send(window, init, "http://127.0.0.1:8870");
      expect(result.current.embedded).toBeNull();
      send(parent, init, "http://127.0.0.1:8870");
      expect(result.current.embedded?.name).toBe("Team server");
      act(() => result.current.embedded?.manage());
      expect(post).toHaveBeenLastCalledWith({ channel: HOST_BRIDGE, type: "open-management", nonce }, "http://127.0.0.1:8870");
      act(() => result.current.embedded?.open(rect));
      expect(post).toHaveBeenLastCalledWith({ channel: HOST_BRIDGE, type: "open", nonce, anchor: rect }, "http://127.0.0.1:8870");
      send(parent, { ...init, name: "Spoofed", nonce: crypto.randomUUID() }, "http://127.0.0.1:8870");
      expect(result.current.embedded?.name).toBe("Team server");
      send(parent, { type: "focus", nonce }, "http://127.0.0.1:8870");
      expect(restore).toHaveBeenCalledOnce();

      for (const value of ["null", "https://example.com", "http://127.0.0.1.evil.test", "file:///tmp/page", "http://127.0.0.1:8870/path"]) {
        expect(isLocalShellOrigin(value), value).toBe(false);
      }
    });
  });
});

describe("host-compatibility", () => {
  const LANGUAGES = ["en", "zh-CN", "zh-TW", "es", "fr", "pt-BR", "id", "ja", "ko", "vi"] as const;

  beforeAll(async () => {
    await loadAllLocaleResources();
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    await i18n.changeLanguage("en");
  });

  describe("host compatibility facts", () => {
    it("distinguishes update precautions from the external guide across locales", async () => {
      for (const language of LANGUAGES) {
        await i18n.changeLanguage(language);
        const profile: RemoteProfile = {
          id: "host", name: "Team server", host: "ubuntu@example.test", port: 22,
          config_path: "", ssh_config: "", identity_file: "", runtime_user: "", connected: false,
          compatibility: { status: "update_host", client_version: "0.3.5", host_version: "0.3.4" },
        };
        render(<HostCompatibilityDialog profile={profile} onClose={vi.fn()} />);
        const dialog = screen.getByRole("dialog");
        const guide = i18n.t("remote.compatibility.guide");
        const preparation = i18n.t("remote.compatibility.preparation");
        expect(preparation, language).not.toBe("remote.compatibility.preparation");
        expect(preparation, language).not.toBe(guide);
        expect(within(dialog).getAllByText(guide), language).toHaveLength(1);
        expect(within(dialog).getByRole("link", { name: guide }), language).toBeVisible();
        expect(dialog.querySelector("summary"), language).toHaveTextContent(preparation);
        expect(dialog.querySelector("details"), language).toHaveTextContent(i18n.t("remote.compatibility.serverUpdateHint"));
        cleanup();
      }
    });

    it("keeps the last host report during exit, but never reuses it for a new host", async () => {
      const getStyle = window.getComputedStyle.bind(window);
      vi.spyOn(window, "getComputedStyle").mockImplementation((node) => {
        const style = getStyle(node);
        if (node.getAttribute("role") !== "dialog") return style;
        return new Proxy(style, {
          get(target, property) {
            if (property === "animationName") return node.getAttribute("data-state") === "closed" ? "exit" : "enter";
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      });
      const profile: RemoteProfile = {
        id: "host", name: "Team server", host: "ubuntu@example.test", port: 22,
        config_path: "", ssh_config: "", identity_file: "", runtime_user: "", connected: true,
        compatibility: { status: "compatible", client_version: "0.3.5", host_version: "0.3.5" },
      };
      const onClose = vi.fn();
      const { rerender } = render(<HostCompatibilityDialog profile={profile} onClose={onClose} />);
      const dialog = screen.getByRole("dialog");
      rerender(<HostCompatibilityDialog profile={undefined} onClose={onClose} />);
      expect(dialog).toHaveAttribute("data-state", "closed");
      expect(dialog).toHaveTextContent("Team server");
      expect(dialog).toHaveTextContent("No update needed to connect.");
      expect(dialog).not.toHaveTextContent("Not checked yet");
      const exit = new Event("animationend", { bubbles: true });
      Object.defineProperty(exit, "animationName", { value: "exit" });
      fireEvent(dialog, exit);
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      rerender(<HostCompatibilityDialog profile={{ ...profile, id: "another", name: "Another server", compatibility: undefined }} onClose={onClose} />);
      expect(screen.getByRole("dialog")).toHaveTextContent("Another server");
      expect(screen.getByRole("status")).toHaveTextContent("Not checked yet");
    });

    it("keeps full version values and their labels in a compact read-only group across locales", async () => {
      const version = "0.3.5-dev+long-build-identifier-0123456789abcdef";
      for (const language of LANGUAGES) {
        await i18n.changeLanguage(language);
        const profile: RemoteProfile = {
          id: "host", name: "Team server", host: "ubuntu@example.test",
          port: 22, config_path: "", ssh_config: "", identity_file: "", runtime_user: "",
          connected: true,
          compatibility: { status: "compatible", client_version: version, host_version: version },
        };
        render(<HostCompatibilityDialog profile={profile} onClose={vi.fn()} />);
        const dialog = screen.getByRole("dialog");
        const terms = within(dialog).getAllByRole("term");
        expect(terms.map((term) => term.textContent), language).toEqual([
          i18n.t("remote.compatibility.client"), i18n.t("remote.compatibility.host"),
        ]);
        const values = within(dialog).getAllByRole("definition");
        expect(values.map((value) => value.textContent), language).toEqual([version, version]);
        expect(dialog.querySelector(".settings-list-row"), language).toBeNull();
        expect(dialog.querySelector(".break-all, .truncate"), language).toBeNull();
        expect(within(dialog).getByRole("status"), language).toHaveTextContent(i18n.t("remote.compatibility.compatibleHint"));
        expect(within(dialog).queryByRole("link"), language).not.toBeInTheDocument();
        cleanup();
      }
    });
  });
});
