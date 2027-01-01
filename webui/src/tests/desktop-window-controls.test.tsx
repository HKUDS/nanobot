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

describe("DesktopWindowChrome", () => {
  const postMessage = vi.fn();
  const listeners = new Set<(event: { data?: unknown }) => void>();

  beforeEach(async () => {
    await setAppLanguage("en");
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 nanobot-window/overlay nanobot-window-controls/1");
    const webview: NonNullable<Window["chrome"]>["webview"] = {
      postMessage,
      addEventListener: (_, listener) => listeners.add(listener),
      removeEventListener: (_, listener) => listeners.delete(listener),
    };
    vi.stubGlobal("chrome", { webview });
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    postMessage.mockClear();
    listeners.clear();
    document.documentElement.classList.remove("dark");
    document.body.style.pointerEvents = "";
    await setAppLanguage("en");
  });

  it("requires the Windows controls capability even with a WebView bridge", () => {
    for (const ua of ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "nanobot-window/overlay", "nanobot-window/overlay-left"]) {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
      const { container, unmount } = render(<DesktopWindowChrome fallbackDrag />, { wrapper: TooltipProvider });
      expect(container.firstChild, ua).toBeNull();
      unmount();
    }
  });

  it("sends window actions, follows maximized state and translates the controls", async () => {
    render(<DesktopWindowChrome />, { wrapper: TooltipProvider });
    const group = screen.getByTestId("topbar-window-controls");
    expect(group).toHaveClass("liquid-glass-capsule");
    expect(group.closest("[data-desktop-window-controls]")).toHaveClass("z-[70]");
    expect(document.querySelector("[data-desktop-drag-strip]")).toBeNull();
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "queryState" });
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowTheme: "light" });

    const min = screen.getByTestId("window-control-minimize");
    const max = screen.getByTestId("window-control-maximize");
    const close = screen.getByTestId("window-control-close");
    fireEvent.click(min);
    fireEvent.click(max);
    fireEvent.click(close);
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "minimize" });
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "toggleMaximize" });
    expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: "close" });

    expect(max).toHaveAttribute("aria-label", "Maximize");
    act(() => {
      for (const listener of listeners) listener({ data: { nanobotWindowState: { maximized: true } } });
    });
    expect(max).toHaveAttribute("aria-label", "Restore");
    expect(max.querySelector('[data-icon="window-restore"]')).not.toBeNull();
    await act(async () => { await setAppLanguage("zh-CN"); });
    expect(max).toHaveAttribute("aria-label", "向下还原");
    expect(min).toHaveAttribute("aria-label", "最小化");
    expect(close).toHaveAttribute("aria-label", "关闭");

    document.documentElement.classList.add("dark");
    await waitFor(() => expect(postMessage).toHaveBeenCalledWith({ nanobotWindowTheme: "dark" }));
  });

  it("renders a fallback drag strip on auth and error screens", () => {
    render(<DesktopWindowChrome fallbackDrag />, { wrapper: TooltipProvider });
    expect(screen.getByTestId("topbar-window-controls")).toBeInTheDocument();
    expect(document.querySelector("[data-desktop-drag-strip]")).not.toBeNull();
  });

  it.each(["dialog", "menu"])("handles the first click without dismissing the modal %s", async (overlay) => {
    const onOpenChange = vi.fn();
    render(
      <TooltipProvider>
        {overlay === "dialog" ? (
          <Dialog open onOpenChange={onOpenChange}>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Modal</DialogTitle>
            </DialogContent>
          </Dialog>
        ) : (
          <DropdownMenu open onOpenChange={onOpenChange}>
            <DropdownMenuTrigger>More</DropdownMenuTrigger>
            <DropdownMenuContent><DropdownMenuItem>Settings</DropdownMenuItem></DropdownMenuContent>
          </DropdownMenu>
        )}
        <DesktopWindowChrome />
      </TooltipProvider>,
    );

    // Radix registers its outside-pointer listener on the next task.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(document.body.style.pointerEvents).toBe("none");
    for (const action of ["minimize", "close"]) {
      const button = screen.getByTestId(`window-control-${action}`);
      fireEvent.pointerDown(button, { button: 0 });
      fireEvent.click(button);
      expect(postMessage).toHaveBeenCalledWith({ nanobotWindowControl: action });
      expect(onOpenChange).not.toHaveBeenCalled();
    }
  });
});
