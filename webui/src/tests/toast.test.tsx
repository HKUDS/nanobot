import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { PersistentToast, ThreadToastViewport, TOAST_ACTION_MS, ToastProvider, useToast, type ToastNotice } from "@/components/ui/toast";
import "@/i18n";

function Trigger({ notice }: { notice: ToastNotice }) {
  const show = useToast();
  return <button onClick={() => show?.(notice)}>Show</button>;
}
afterEach(() => vi.useRealTimers());

it("keeps repeated errors until dismissed, without running expiry or recovery on dismiss", () => {
  vi.useFakeTimers();
  const notice: ToastNotice = { tone: "error", message: "Connection failed" };
  const { rerender } = render(<Trigger notice={notice} />, { wrapper: ToastProvider });
  const show = () => fireEvent.click(screen.getByText("Show"));
  show(); show();
  act(() => vi.advanceTimersByTime(2 * TOAST_ACTION_MS));
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("alert")).toBeNull();

  const retry = vi.fn();
  const expire = vi.fn();
  rerender(<Trigger notice={{ ...notice, onExpire: expire, action: { label: "Retry", run: retry } }} />);
  show();
  act(() => vi.advanceTimersByTime(2 * TOAST_ACTION_MS));
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(retry).not.toHaveBeenCalled();
  expect(expire).not.toHaveBeenCalled();
});

it("uses the latest keyed error action but never coalesces timed Undo decisions", () => {
  vi.useFakeTimers();
  const first = vi.fn();
  const second = vi.fn();
  const undo = vi.fn();
  const expire = vi.fn();
  const notice: ToastNotice = { tone: "error", message: "Copy failed", dedupeKey: "copy", action: { label: "Retry", run: first } };
  const { rerender } = render(<Trigger notice={notice} />, { wrapper: ToastProvider });
  const show = () => fireEvent.click(screen.getByText("Show"));
  show();
  rerender(<Trigger notice={{ ...notice, action: { label: "Retry", run: second } }} />);
  show();
  act(() => vi.advanceTimersByTime(2 * TOAST_ACTION_MS));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledTimes(1);

  rerender(<Trigger notice={{ tone: "pending", message: "Pending", dedupeKey: "copy", onExpire: expire,
    action: { label: "Undo", run: undo } }} />);
  show(); show();
  const buttons = screen.getAllByRole("button", { name: "Undo" });
  expect(buttons).toHaveLength(2);
  fireEvent.click(buttons[0]);
  expect(undo).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(TOAST_ACTION_MS - 1));
  expect(expire).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1));
  expect(expire).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("status")).toBeNull();
});

it("portals toasts to document.body at z-[90], stays interactive over dialogs/menus, and hides inert hosts", async () => {
  const retry = vi.fn();
  function Harness({ inert = false, dialogOpen = true }: { inert?: boolean; dialogOpen?: boolean }) {
    const show = useToast();
    return <div id="root" {...(inert ? { inert: "", "aria-hidden": "true" } : {})}>
      <ThreadToastViewport><PersistentToast tone="info" message="Pane notice" /></ThreadToastViewport>
      <DropdownMenu open={!dialogOpen}>
        <DropdownMenuTrigger asChild><button type="button">Menu</button></DropdownMenuTrigger>
        <DropdownMenuContent><DropdownMenuItem>Item</DropdownMenuItem></DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={dialogOpen}>
        <DialogContent>
          <DialogTitle>Settings</DialogTitle><DialogDescription>Config</DialogDescription>
          <button type="button" onClick={() => show?.({ tone: "error", message: "Save failed", action: { label: "Retry", run: retry } })}>Save</button>
        </DialogContent>
      </Dialog>
    </div>;
  }
  const { rerender } = render(<Harness />, { wrapper: ToastProvider });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  const globalViewport = screen.getByRole("alert").closest("body > [data-toast-viewport='global']") as HTMLElement;
  expect(globalViewport).toHaveClass("z-[90]");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(retry).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("dialog", { name: "Settings" })).toBeVisible();

  rerender(<Harness dialogOpen={false} />);
  const threadViewport = screen.getByText("Pane notice").closest("body > [data-toast-viewport='thread']") as HTMLElement;
  await waitFor(() => expect(threadViewport).toBeVisible());
  const threadAnchor = document.querySelector("[data-toast-anchor='thread']") as HTMLElement;
  const threadHost = threadAnchor.parentElement as HTMLElement;
  threadHost.getBoundingClientRect = () => ({ left: 0, right: 400, top: 0, bottom: 800, width: 400, height: 800 } as DOMRect);
  fireEvent(window, new Event("resize"));
  expect(threadViewport.style.left).toBe("12px");
  expect(threadViewport.style.getPropertyValue("--toast-host-top")).toBe("");
  threadHost.getBoundingClientRect = () => new DOMRect(0, 20, 400, 780);
  fireEvent(window, new Event("resize"));
  expect(threadViewport.style.getPropertyValue("--toast-host-top")).toBe("32px");
  rerender(<Harness dialogOpen={false} inert />);
  await waitFor(() => expect(threadViewport.style.visibility).toBe("hidden"));
});

it("lets keyboard users focus and cycle active toast actions via F8 while a modal dialog is open and marks narrow dividers", () => {
  const retry = vi.fn();
  function ModalToastHarness() {
    const show = useToast();
    return (
      <Dialog open>
        <DialogContent>
          <DialogTitle>Provider settings</DialogTitle>
          <DialogDescription>Configure credentials</DialogDescription>
          <button
            type="button"
            onClick={() => show?.({
              tone: "error",
              message: "Authorization failed",
              details: { label: "Details", render: () => <div>Diagnostics</div> },
              action: { label: "Retry", run: retry },
            })}
          >
            Trigger error
          </button>
        </DialogContent>
      </Dialog>
    );
  }

  render(<ModalToastHarness />, { wrapper: ToastProvider });
  const trigger = screen.getByRole("button", { name: "Trigger error" });
  trigger.focus();
  fireEvent.click(trigger);

  const viewport = document.querySelector("[data-toast-viewport='global']") as HTMLElement;
  expect(viewport).toHaveAttribute("aria-keyshortcuts", "F8");
  expect(viewport).not.toHaveAttribute("aria-hidden", "true");
  expect(viewport.querySelector(".toast-actions-divider")).not.toBeNull();

  const detailsBtn = screen.getByRole("button", { name: "Details" });
  const dismissBtn = screen.getByRole("button", { name: "Dismiss" });
  const retryBtn = screen.getByRole("button", { name: "Retry" });

  fireEvent.keyDown(document, { key: "F8" });
  expect(detailsBtn).toHaveFocus();

  fireEvent.keyDown(detailsBtn, { key: "Tab" });
  expect(dismissBtn).toHaveFocus();

  fireEvent.keyDown(dismissBtn, { key: "Tab" });
  expect(retryBtn).toHaveFocus();

  fireEvent.keyDown(retryBtn, { key: "Escape" });
  expect(trigger).toHaveFocus();
  expect(screen.getByRole("dialog", { name: "Provider settings" })).toBeVisible();
});

it("pauses a timed Undo toast while its action button is focused", () => {
  vi.useFakeTimers();
  const undo = vi.fn();
  const expire = vi.fn();
  render(
    <Trigger
      notice={{
        tone: "pending",
        message: "Deleting topic",
        action: { label: "Undo", run: undo },
        onExpire: expire,
      }}
    />,
    { wrapper: ToastProvider },
  );

  fireEvent.click(screen.getByText("Show"));
  const undoBtn = screen.getByRole("button", { name: "Undo" });
  fireEvent.focus(undoBtn);
  act(() => vi.advanceTimersByTime(TOAST_ACTION_MS + 1));
  expect(expire).not.toHaveBeenCalled();
  expect(undoBtn).toBeInTheDocument();

  fireEvent.blur(undoBtn);
  act(() => vi.advanceTimersByTime(TOAST_ACTION_MS + 1));
  expect(expire).toHaveBeenCalledTimes(1);
});
