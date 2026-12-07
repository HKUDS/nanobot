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
  act(() => vi.advanceTimersByTime(899));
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
  act(() => vi.advanceTimersByTime(900));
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

function mockAdjacentBottomHintRects() {
  const rect = (left: number, top: number, width: number, height: number) =>
    ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.textContent === "First") return rect(0, 0, 28, 28);
    if (this.textContent === "Second") return rect(30, 0, 28, 28);
    if (this.getAttribute("role") === "tooltip" || this.querySelector("[role=tooltip]")) return rect(-40, 32, 112, 24);
    return rect(0, 0, 0, 0);
  });
}

it("switches immediately to an adjacent hint when sliding along the lower edge", () => {
  vi.useFakeTimers();
  const spy = mockAdjacentBottomHintRects();
  try {
    render(<TooltipProvider>{["First", "Second"].map(label => (
      <HoverHint key={label} side="bottom" content={`${label} help`}><button>{label}</button></HoverHint>
    ))}</TooltipProvider>);
    const first = screen.getByRole("button", { name: "First" });
    const second = screen.getByRole("button", { name: "Second" });
    const mouse = { pointerType: "mouse" };

    fireEvent.pointerMove(first, { ...mouse, clientX: 14, clientY: 25 });
    act(() => vi.advanceTimersByTime(900));
    expect(first).toHaveAttribute("data-state", "delayed-open");
    expect(screen.getByRole("tooltip")).toHaveTextContent("First help");

    // Slide horizontally along the lower edge into the adjacent button inside First's grace area.
    fireEvent.pointerLeave(first, { ...mouse, clientX: 28, clientY: 25 });
    fireEvent.pointerMove(second, { ...mouse, clientX: 38, clientY: 25 });
    expect(first).toHaveAttribute("data-state", "closed");
    expect(second).toHaveAttribute("data-state", "instant-open");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Second help");
  } finally {
    spy.mockRestore();
  }
});

it("keeps a hint open while hovering its bubble and still quick-switches to a neighbour", () => {
  vi.useFakeTimers();
  const spy = mockAdjacentBottomHintRects();
  try {
    render(<TooltipProvider>{["First", "Second"].map(label => (
      <HoverHint key={label} side="bottom" content={`${label} help`}><button>{label}</button></HoverHint>
    ))}</TooltipProvider>);
    const first = screen.getByRole("button", { name: "First" });
    const second = screen.getByRole("button", { name: "Second" });
    const mouse = { pointerType: "mouse" };

    fireEvent.pointerMove(first, { ...mouse, clientX: 14, clientY: 25 });
    act(() => vi.advanceTimersByTime(900));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("First help");

    // Move downward through the offset gap onto the tooltip bubble and pause beyond skipDelayDuration.
    fireEvent.pointerLeave(first, { ...mouse, clientX: 14, clientY: 28 });
    fireEvent.pointerMove(document.body, { ...mouse, clientX: 14, clientY: 30 });
    fireEvent.pointerMove(tooltip, { ...mouse, clientX: 14, clientY: 44 });
    act(() => vi.advanceTimersByTime(500));
    expect(screen.getByRole("tooltip")).toHaveTextContent("First help");

    // Moving onto the neighbouring trigger still switches immediately, and moving into empty space closes it.
    fireEvent.pointerMove(second, { ...mouse, clientX: 44, clientY: 14 });
    expect(first).toHaveAttribute("data-state", "closed");
    expect(second).toHaveAttribute("data-state", "instant-open");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Second help");

    fireEvent.pointerLeave(second, { ...mouse, clientX: 44, clientY: 0 });
    fireEvent.pointerMove(document.body, { ...mouse, clientX: 200, clientY: 200 });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  } finally {
    spy.mockRestore();
  }
});
