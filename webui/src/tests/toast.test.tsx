import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TOAST_ACTION_MS, ToastProvider, useToast, type ToastNotice } from "@/components/ui/toast";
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
