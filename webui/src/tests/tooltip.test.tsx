import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HoverHint, TooltipProvider } from "@/components/ui/tooltip";

function Hints() {
  return <TooltipProvider>{["First", "Second"].map(label => (
    <HoverHint key={label} content={`${label} help`}><button>{label}</button></HoverHint>
  ))}</TooltipProvider>;
}

afterEach(() => vi.useRealTimers());

it("delays the first hover, skips the wait on a quick switch, and resets after a pause", () => {
  vi.useFakeTimers();
  render(<Hints />);
  const first = screen.getByRole("button", { name: "First" });
  const second = screen.getByRole("button", { name: "Second" });
  const mouse = { pointerType: "mouse" };
  const leave = (trigger: HTMLElement) => {
    fireEvent.pointerLeave(trigger, mouse);
    fireEvent.pointerMove(document.body, { ...mouse, clientX: 1000, clientY: 1000 });
  };

  fireEvent.pointerMove(first, mouse);
  act(() => vi.advanceTimersByTime(499));
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.getByRole("tooltip")).toHaveTextContent("First help");
  leave(first);
  act(() => vi.advanceTimersByTime(100));
  fireEvent.pointerMove(second, mouse);
  expect(screen.getByRole("tooltip")).toHaveTextContent("Second help");
  leave(second);
  act(() => vi.advanceTimersByTime(500));
  fireEvent.pointerMove(first, mouse);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  act(() => vi.advanceTimersByTime(500));
  expect(screen.getByRole("tooltip")).toHaveTextContent("First help");
});

it("shows keyboard focus help immediately", () => {
  render(<Hints />);
  fireEvent.focus(screen.getByRole("button", { name: "First" }));
  expect(screen.getByRole("tooltip")).toHaveTextContent("First help");
});

it("does not revive a disabled hint without a fresh focus interaction", () => {
  const hint = (enabled: boolean) => <HoverHint enabled={enabled} content="Permission help"><button>Permission</button></HoverHint>;
  const { rerender } = render(hint(true));
  const trigger = screen.getByRole("button", { name: "Permission" });
  fireEvent.focus(trigger);
  expect(screen.getByRole("tooltip")).toHaveTextContent("Permission help");
  rerender(hint(false));
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  rerender(hint(true));
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Permission" })).toBe(trigger);
  fireEvent.blur(trigger);
  fireEvent.focus(trigger);
  expect(screen.getByRole("tooltip")).toHaveTextContent("Permission help");
});
