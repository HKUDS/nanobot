import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DesktopWindowChrome } from "@/components/shell/DesktopWindowControls";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
    document.body.style.pointerEvents = "";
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

  it("renders root capsule controls and syncs maximized, theme, and locale state", async () => {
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
        <DesktopWindowChrome fallbackDrag={false} />
      </TooltipProvider>,
    );

    const group = screen.getByTestId("topbar-window-controls");
    const minButton = screen.getByTestId("window-control-minimize");
    const maxButton = screen.getByTestId("window-control-maximize");
    const closeButton = screen.getByTestId("window-control-close");

    expect(group).toHaveClass("liquid-glass-capsule");
    expect(group.closest("[data-desktop-window-controls]")).toHaveClass("z-[70]");
    expect(minButton).toHaveClass("icon-action");
    expect(maxButton).toHaveClass("icon-action");
    expect(closeButton).toHaveClass("icon-action");
    expect(minButton.querySelector('[data-icon="window-minimize"]')).not.toBeNull();
    expect(maxButton.querySelector('[data-icon="window-maximize"]')).not.toBeNull();
    expect(closeButton.querySelector('[data-icon="window-close"]')).not.toBeNull();
    expect(document.querySelector("[data-desktop-drag-strip]")).toBeNull();
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "queryState" });
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowTheme: "light" });
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowLocale: "en" });

    fireEvent.click(minButton);
    fireEvent.click(maxButton);
    fireEvent.click(closeButton);

    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "minimize" });
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "toggleMaximize" });
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "close" });

    expect(maxButton).toHaveAttribute("aria-label", "Maximize");

    act(() => {
      for (const listener of listeners) {
        listener({ data: { nanobotWindowState: { maximized: true } } });
      }
    });
    expect(maxButton).toHaveAttribute("aria-label", "Restore");
    expect(maxButton.querySelector('[data-icon="window-restore"]')).not.toBeNull();

    await act(async () => {
      await setAppLanguage("zh-CN");
    });
    expect(maxButton).toHaveAttribute("aria-label", "向下还原");
    expect(minButton).toHaveAttribute("aria-label", "最小化");
    expect(closeButton).toHaveAttribute("aria-label", "关闭");
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith({ nanobotWindowLocale: "zh-CN" });
    });

    act(() => {
      document.documentElement.classList.add("dark");
    });
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith({ nanobotWindowTheme: "dark" });
    });
  });

  it("renders fallback drag strip on auth and error screens", () => {
    const postMessage = vi.fn();
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 nanobot-window/overlay nanobot-window-controls/1",
      configurable: true,
    });
    window.chrome = { webview: { postMessage } };

    render(
      <TooltipProvider>
        <DesktopWindowChrome fallbackDrag />
      </TooltipProvider>,
    );

    expect(screen.getByTestId("topbar-window-controls")).toBeInTheDocument();
    expect(document.querySelector("[data-desktop-drag-strip]")).not.toBeNull();
  });

  it("fires window actions on the first click while a modal Dialog is open without dismissing it", async () => {
    const postMessage = vi.fn();
    const onOpenChange = vi.fn();
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 nanobot-window/overlay nanobot-window-controls/1",
      configurable: true,
    });
    window.chrome = { webview: { postMessage } };

    render(
      <TooltipProvider>
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent>
            <DialogTitle>Modal</DialogTitle>
          </DialogContent>
        </Dialog>
        <DesktopWindowChrome />
      </TooltipProvider>,
    );

    // Wait past Radix DismissableLayer's setTimeout(0) listener registration.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(document.body.style.pointerEvents).toBe("none");

    const minButton = screen.getByTestId("window-control-minimize");
    const closeButton = screen.getByTestId("window-control-close");

    fireEvent.pointerDown(minButton, { button: 0 });
    fireEvent.click(minButton);
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "minimize" });
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.pointerDown(closeButton, { button: 0 });
    fireEvent.click(closeButton);
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "close" });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("fires close on the first click while a modal DropdownMenu is open", async () => {
    const postMessage = vi.fn();
    const onOpenChange = vi.fn();
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 nanobot-window/overlay nanobot-window-controls/1",
      configurable: true,
    });
    window.chrome = { webview: { postMessage } };

    render(
      <TooltipProvider>
        <DropdownMenu open onOpenChange={onOpenChange}>
          <DropdownMenuTrigger asChild>
            <button type="button">More</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Settings</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <DesktopWindowChrome />
      </TooltipProvider>,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(document.body.style.pointerEvents).toBe("none");

    const closeButton = screen.getByTestId("window-control-close");
    fireEvent.pointerDown(closeButton, { button: 0 });
    fireEvent.click(closeButton);
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "close" });
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
