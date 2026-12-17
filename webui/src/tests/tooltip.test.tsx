import { useDirection } from "@radix-ui/react-direction";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { HoverHint, TooltipProvider, TruncatedTextTooltip } from "@/components/ui/tooltip";
import { TruncatedLabelsHint } from "@/components/ui/truncated-text-tooltip";
import { setAppLanguage } from "@/i18n";

function Hints() {
  return <TooltipProvider>{["First", "Second"].map(label => (
    <HoverHint key={label} content={`${label} help`}><button>{label}</button></HoverHint>
  ))}</TooltipProvider>;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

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

function setOverflowMetrics(element: HTMLElement, scrollWidth: number, clientWidth: number) {
  Object.defineProperties(element, {
    scrollWidth: { configurable: true, value: scrollWidth },
    clientWidth: { configurable: true, value: clientWidth },
  });
}

it("mounts zero ResizeObservers or font listeners across 100 idle TruncatedLabelsHint rows", () => {
  const OriginalResizeObserver = globalThis.ResizeObserver;
  let observerConstructions = 0;
  class CountingResizeObserver extends OriginalResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      observerConstructions += 1;
      super(callback);
    }
  }
  globalThis.ResizeObserver = CountingResizeObserver;

  const originalFontsDescriptor = Object.getOwnPropertyDescriptor(document, "fonts")
    ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(document), "fonts");
  let fontsReadyCallbacks = 0;
  const trackedReady = {
    then: (...args: Parameters<Promise<FontFaceSet>["then"]>) => {
      fontsReadyCallbacks += 1;
      return Promise.resolve(document.fonts).then(...args);
    },
  };
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { ready: trackedReady },
  });

  try {
    const renderRows = (suffix: string) => (
      <TooltipProvider>
        {Array.from({ length: 100 }, (_, index) => (
          <TruncatedLabelsHint key={index}>
            <button type="button">
              <span
                data-row-label={index}
                className="truncate"
              >
                {`Preset ${index} ${suffix}`}
              </span>
            </button>
          </TruncatedLabelsHint>
        ))}
      </TooltipProvider>
    );

    const { container, rerender } = render(renderRows("v1"));
    container.querySelectorAll<HTMLElement>("[data-row-label]").forEach((label, index) => {
      setOverflowMetrics(label, index % 2 === 0 ? 240 : 60, 100);
    });

    expect(observerConstructions).toBe(0);
    expect(fontsReadyCallbacks).toBe(0);

    rerender(renderRows("v2"));
    expect(observerConstructions).toBe(0);
    expect(fontsReadyCallbacks).toBe(0);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  } finally {
    if (originalFontsDescriptor) {
      Object.defineProperty(document, "fonts", originalFontsDescriptor);
    } else {
      Reflect.deleteProperty(document, "fonts");
    }
    globalThis.ResizeObserver = OriginalResizeObserver;
  }
});

it("checks TruncatedLabelsHint overflow lazily on hover and focus and reflects resizes", () => {
  vi.useFakeTimers();
  const OriginalResizeObserver = globalThis.ResizeObserver;
  const activeObservers = new Set<TrackingResizeObserver>();
  let activeTargets = 0;
  class TrackingResizeObserver {
    readonly targets = new Set<Element>();
    readonly callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }
    observe(target: Element) {
      if (!this.targets.has(target)) {
        this.targets.add(target);
        activeTargets += 1;
      }
      activeObservers.add(this);
    }
    unobserve(target: Element) {
      if (this.targets.delete(target)) {
        activeTargets -= 1;
      }
      if (this.targets.size === 0) activeObservers.delete(this);
    }
    disconnect() {
      activeTargets -= this.targets.size;
      this.targets.clear();
      activeObservers.delete(this);
    }
  }
  globalThis.ResizeObserver = TrackingResizeObserver as unknown as typeof ResizeObserver;
  const notifyResize = () => {
    act(() => {
      for (const observer of Array.from(activeObservers)) {
        const entries = Array.from(observer.targets, (target) => ({
          target,
          contentRect: target.getBoundingClientRect(),
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: [],
        })) as ResizeObserverEntry[];
        if (entries.length > 0) {
          observer.callback(entries, observer as unknown as ResizeObserver);
        }
      }
    });
  };

  try {
    render(
      <TooltipProvider>
        <TruncatedLabelsHint>
          <button type="button" aria-label="Preset row">
            <span data-testid="preset-title" className="truncate">Primary preset</span>
            <span data-testid="preset-model" className="truncate">openai-codex/gpt-6.1-sol</span>
            <span data-testid="preset-budget" className="truncate">500K max</span>
          </button>
        </TruncatedLabelsHint>
        <TruncatedTextTooltip tabIndex={0} data-testid="direct-label" text="Short project" />
      </TooltipProvider>,
    );

    const row = screen.getByRole("button", { name: "Preset row" });
    const title = screen.getByTestId("preset-title");
    const model = screen.getByTestId("preset-model");
    const budget = screen.getByTestId("preset-budget");
    const direct = screen.getByTestId("direct-label");

    setOverflowMetrics(title, 80, 120);
    setOverflowMetrics(model, 90, 120);
    setOverflowMetrics(budget, 50, 120);
    setOverflowMetrics(direct, 60, 120);

    const mouse = { pointerType: "mouse" };

    // Non-truncated controls do not open on focus or hover.
    fireEvent.focus(row);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.blur(row);

    fireEvent.pointerEnter(row, mouse);
    fireEvent.pointerMove(row, mouse);
    act(() => vi.advanceTimersByTime(900));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.pointerLeave(row, mouse);
    expect(activeTargets).toBe(0);

    // Resize between hovers makes the model label overflow; next focus and hover open immediately / after delay.
    setOverflowMetrics(model, 240, 100);
    fireEvent.focus(row);
    expect(screen.getByRole("tooltip").textContent).toBe("openai-codex/gpt-6.1-sol");
    fireEvent.blur(row);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(activeTargets).toBe(0);
    act(() => vi.advanceTimersByTime(500));

    fireEvent.pointerEnter(row, mouse);
    fireEvent.pointerMove(row, mouse);
    act(() => vi.advanceTimersByTime(899));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("tooltip").textContent).toBe("openai-codex/gpt-6.1-sol");

    // While open, a second label truncating updates the tooltip, and widening all labels closes it cleanly.
    setOverflowMetrics(title, 200, 100);
    notifyResize();
    expect(screen.getByRole("tooltip").textContent).toBe("Primary preset\nopenai-codex/gpt-6.1-sol");

    setOverflowMetrics(title, 80, 120);
    setOverflowMetrics(model, 90, 120);
    notifyResize();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(activeTargets).toBe(0);
    fireEvent.pointerLeave(row, mouse);

    // Subsequent resize on TruncatedTextTooltip restores eligibility on the next interaction.
    act(() => vi.advanceTimersByTime(500));
    fireEvent.focus(direct);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.blur(direct);

    setOverflowMetrics(direct, 220, 80);
    fireEvent.focus(direct);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Short project");
    fireEvent.blur(direct);
    expect(activeTargets).toBe(0);
  } finally {
    globalThis.ResizeObserver = OriginalResizeObserver;
  }
});

it("quick-switches to an adjacent truncated label hint while ignoring non-truncated neighbours in the grace area", () => {
  vi.useFakeTimers();
  const rect = (left: number, top: number, width: number, height: number) =>
    ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.textContent === "First") return rect(0, 0, 28, 28);
    if (this.textContent === "Short") return rect(30, 0, 28, 28);
    if (this.textContent === "Clipped") return rect(60, 0, 28, 28);
    if (this.textContent === "IsolatedClipped") return rect(90, 0, 28, 28);
    if (this.getAttribute("role") === "tooltip" || this.querySelector("[role=tooltip]")) return rect(-20, 32, 160, 24);
    return rect(0, 0, 0, 0);
  });

  try {
    render(
      <>
        <TooltipProvider>
          <HoverHint side="bottom" content="First help"><button>First</button></HoverHint>
          <TruncatedLabelsHint><button className="truncate">Short</button></TruncatedLabelsHint>
          <TruncatedLabelsHint><button className="truncate">Clipped</button></TruncatedLabelsHint>
        </TooltipProvider>
        <TooltipProvider>
          <TruncatedLabelsHint><button className="truncate">IsolatedClipped</button></TruncatedLabelsHint>
        </TooltipProvider>
      </>,
    );
    const first = screen.getByRole("button", { name: "First" });
    const short = screen.getByRole("button", { name: "Short" });
    const clipped = screen.getByRole("button", { name: "Clipped" });
    const isolatedClipped = screen.getByRole("button", { name: "IsolatedClipped" });
    setOverflowMetrics(short, 40, 80);
    setOverflowMetrics(clipped, 200, 80);
    setOverflowMetrics(isolatedClipped, 200, 80);
    const mouse = { pointerType: "mouse" };

    fireEvent.pointerMove(first, { ...mouse, clientX: 14, clientY: 25 });
    act(() => vi.advanceTimersByTime(900));
    expect(screen.getByRole("tooltip")).toHaveTextContent("First help");

    // Passing across a non-truncated TruncatedLabelsHint inside First's grace area does not close First.
    fireEvent.pointerLeave(first, { ...mouse, clientX: 28, clientY: 25 });
    fireEvent.pointerEnter(short, { ...mouse, clientX: 38, clientY: 25 });
    fireEvent.pointerMove(short, { ...mouse, clientX: 38, clientY: 25 });
    expect(short).not.toHaveAttribute("data-hover-hint-trigger");
    expect(screen.getByRole("tooltip")).toHaveTextContent("First help");
    fireEvent.pointerLeave(short, { ...mouse, clientX: 58, clientY: 25 });

    // Moving onto an adjacent truncated TruncatedLabelsHint immediately switches to it.
    fireEvent.pointerEnter(clipped, { ...mouse, clientX: 68, clientY: 25 });
    fireEvent.pointerMove(clipped, { ...mouse, clientX: 68, clientY: 25 });
    expect(first).toHaveAttribute("data-state", "closed");
    expect(clipped).toHaveAttribute("data-state", "instant-open");
    expect(clipped).toHaveAttribute("data-hover-hint-trigger", "");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Clipped");

    // Leaving into a truncated trigger in a separate TooltipProvider still yields the grace area immediately.
    fireEvent.pointerLeave(clipped, { ...mouse, clientX: 88, clientY: 25 });
    fireEvent.pointerEnter(isolatedClipped, { ...mouse, clientX: 98, clientY: 25 });
    fireEvent.pointerMove(isolatedClipped, { ...mouse, clientX: 98, clientY: 25 });
    expect(clipped).toHaveAttribute("data-state", "closed");
    expect(clipped).not.toHaveAttribute("data-hover-hint-trigger");
    expect(isolatedClipped).toHaveAttribute("data-hover-hint-trigger", "");
  } finally {
    spy.mockRestore();
  }
});

it("keeps disabled HoverHint triggers keyboard-focusable and toggles them on touch tap", () => {
  render(
    <TooltipProvider>
      <HoverHint content="Restart gateway before changing">
        <button type="button" disabled>Restart</button>
      </HoverHint>
    </TooltipProvider>,
  );

  const button = screen.getByRole("button", { name: "Restart" });
  expect(button).toBeDisabled();
  const wrapper = button.parentElement as HTMLElement;
  expect(wrapper.tagName).toBe("SPAN");
  expect(wrapper).toHaveAttribute("tabindex", "0");

  fireEvent.focus(wrapper);
  expect(screen.getByRole("tooltip")).toHaveTextContent("Restart gateway before changing");
  fireEvent.blur(wrapper);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

  // Touch tap toggles open on first tap and closes on second tap.
  fireEvent.pointerDown(wrapper, { pointerType: "touch" });
  fireEvent.click(wrapper);
  expect(screen.getByRole("tooltip")).toHaveTextContent("Restart gateway before changing");
  fireEvent.pointerDown(wrapper, { pointerType: "touch" });
  fireEvent.click(wrapper);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
});

it("preserves HoverHint button DOM identity when disabled toggles", () => {
  const renderHint = (disabled: boolean) => (
    <TooltipProvider>
      <HoverHint content="Resend message">
        <button type="button" disabled={disabled}>Resend</button>
      </HoverHint>
    </TooltipProvider>
  );
  const { rerender } = render(renderHint(false));
  const button = screen.getByRole("button", { name: "Resend" });
  const wrapper = button.parentElement as HTMLElement;
  expect(button).toBeEnabled();
  expect(wrapper).not.toHaveAttribute("tabindex");

  fireEvent.focus(button);
  expect(button).toHaveAttribute("data-state", "instant-open");
  fireEvent.blur(button);
  expect(button).toHaveAttribute("data-state", "closed");

  rerender(renderHint(true));
  expect(screen.getByRole("button", { name: "Resend" })).toBe(button);
  expect(button).toBeDisabled();
  expect(wrapper).toHaveAttribute("tabindex", "0");

  rerender(renderHint(false));
  expect(screen.getByRole("button", { name: "Resend" })).toBe(button);
  expect(button).toBeEnabled();
  expect(wrapper).not.toHaveAttribute("tabindex");
});

it("makes TruncatedTextTooltip keyboard-focusable by default and toggleable by touch when overflowing", () => {
  render(
    <TooltipProvider>
      <TruncatedTextTooltip data-testid="auto-focus-label" text="Very long truncated heading" />
    </TooltipProvider>,
  );
  const label = screen.getByTestId("auto-focus-label");
  expect(label).toHaveAttribute("tabindex", "0");
  setOverflowMetrics(label, 240, 80);

  fireEvent.focus(label);
  expect(screen.getByRole("tooltip")).toHaveTextContent("Very long truncated heading");
  fireEvent.blur(label);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

  fireEvent.pointerDown(label, { pointerType: "touch" });
  fireEvent.click(label);
  expect(screen.getByRole("tooltip")).toHaveTextContent("Very long truncated heading");
  fireEvent.pointerDown(label, { pointerType: "touch" });
  fireEvent.click(label);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
});

it("toggles SettingsHint cleanly on repeated touch taps and outside taps", () => {
  render(
    <TooltipProvider>
      <SettingsHint description="Detailed explanation">Setting label</SettingsHint>
      <button type="button">Outside</button>
    </TooltipProvider>,
  );

  const trigger = screen.getByRole("button", { name: "Setting label" });
  fireEvent.pointerDown(trigger, { pointerType: "touch" });
  fireEvent.click(trigger, { detail: 1 });
  expect(screen.getByRole("tooltip")).toHaveTextContent("Detailed explanation");

  // Second tap closes instead of staying stuck open.
  fireEvent.pointerDown(trigger, { pointerType: "touch" });
  fireEvent.click(trigger, { detail: 1 });
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

  // Reopen and dismiss via outside tap.
  fireEvent.pointerDown(trigger, { pointerType: "touch" });
  fireEvent.click(trigger, { detail: 1 });
  expect(screen.getByRole("tooltip")).toHaveTextContent("Detailed explanation");
  fireEvent.pointerDown(screen.getByRole("button", { name: "Outside" }), { pointerType: "touch" });
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
});

it("provides Radix DirectionProvider matching document and locale direction", async () => {
  function DirReadout() {
    return <span data-testid="radix-dir">{useDirection()}</span>;
  }
  render(<TooltipProvider><DirReadout /></TooltipProvider>);
  expect(screen.getByTestId("radix-dir")).toHaveTextContent("ltr");
  await act(async () => {
    await setAppLanguage("he");
  });
  expect(document.documentElement.dir).toBe("rtl");
  expect(screen.getByTestId("radix-dir")).toHaveTextContent("rtl");
  await act(async () => {
    await setAppLanguage("en");
  });
  expect(document.documentElement.dir).toBe("ltr");
  expect(screen.getByTestId("radix-dir")).toHaveTextContent("ltr");
});
