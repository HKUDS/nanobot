import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DesktopWindowChrome } from "@/components/shell/DesktopWindowControls";
import { TooltipProvider } from "@/components/ui/tooltip-primitives";
import { setAppLanguage } from "@/i18n";

type MessageListener = (event: { data?: unknown }) => void;

describe("DesktopWindowChrome", () => {
  const originalUserAgent = navigator.userAgent;
  let originalChrome: Window["chrome"];

  beforeEach(async () => {
    originalChrome = window.chrome;
    document.documentElement.classList.remove("dark");
    await setAppLanguage("en");
  });

  afterEach(async () => {
    cleanup();
    Object.defineProperty(window.navigator, "userAgent", {
      value: originalUserAgent,
      configurable: true,
    });
    if (originalChrome === undefined) {
      delete window.chrome;
    } else {
      window.chrome = originalChrome;
    }
    document.documentElement.classList.remove("dark");
    await setAppLanguage("en");
  });

  it("renders nothing for ordinary browsers, macOS, and Linux overlays", () => {
    for (const ua of [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      "Mozilla/5.0 nanobot-window/overlay",
      "Mozilla/5.0 nanobot-window/overlay-left",
    ]) {
      Object.defineProperty(window.navigator, "userAgent", { value: ua, configurable: true });
      const { container } = render(
        <TooltipProvider>
          <DesktopWindowChrome fallbackDrag />
        </TooltipProvider>,
      );
      expect(container.firstChild, ua).toBeNull();
      cleanup();
    }
  });

  it("renders capsule window controls, forwards actions, and tracks maximized and theme state", async () => {
    const postMessage = vi.fn();
    const listeners = new Set<MessageListener>();
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 nanobot-window/overlay nanobot-window-controls/1",
      configurable: true,
    });
    window.chrome = {
      webview: {
        postMessage,
        addEventListener: (_type, listener) => listeners.add(listener),
        removeEventListener: (_type, listener) => listeners.delete(listener),
      },
    };

    render(
      <TooltipProvider>
        <DesktopWindowChrome fallbackDrag />
      </TooltipProvider>,
    );

    const group = screen.getByTestId("topbar-window-controls");
    expect(group).toHaveClass("liquid-glass-capsule");
    expect(document.querySelector("[data-desktop-drag-strip]")).not.toBeNull();
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "queryState" });
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowTheme: "light" });

    fireEvent.click(screen.getByTestId("window-control-minimize"));
    fireEvent.click(screen.getByTestId("window-control-maximize"));
    fireEvent.click(screen.getByTestId("window-control-close"));

    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "minimize" });
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "toggleMaximize" });
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "close" });

    expect(screen.getByTestId("window-control-maximize")).toHaveAttribute("aria-label", "Maximize");

    act(() => {
      for (const listener of listeners) {
        listener({ data: { nanobotWindowState: { maximized: true } } });
      }
    });
    expect(screen.getByTestId("window-control-maximize")).toHaveAttribute("aria-label", "Restore");

    await act(async () => {
      await setAppLanguage("zh-CN");
    });
    expect(screen.getByTestId("window-control-maximize")).toHaveAttribute("aria-label", "向下还原");
    expect(screen.getByTestId("window-control-minimize")).toHaveAttribute("aria-label", "最小化");
    expect(screen.getByTestId("window-control-close")).toHaveAttribute("aria-label", "关闭");

    act(() => {
      document.documentElement.classList.add("dark");
    });
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith({ nanobotWindowTheme: "dark" });
    });
  });
});
