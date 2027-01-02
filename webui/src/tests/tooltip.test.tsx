import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useDirection } from "@radix-ui/react-direction";
import { act, cleanup, fireEvent, render, screen, createEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi, describe, beforeEach } from "vitest";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { NumberInput, ReadOnlyRow } from "@/components/settings/shared/SettingsControls";
import { moveOption } from "@/components/ui/form-control";
import { SidebarPanel } from "@/components/ui/sidebar-panel";
import { HoverHint, TooltipProvider } from "@/components/ui/tooltip";
import { TruncatedLabelsHint } from "@/components/ui/truncated-text-tooltip";
import { setAppLanguage } from "@/i18n";
import { focusWithTab } from "./focus-with-tab";
import { type KeyboardEvent, useState, useRef } from "react";
import { ComboboxOption, useComboboxNavigation } from "@/components/ui/combobox";
import { Dialog, DialogContent, DialogTitle, DialogTrigger, DialogDescription } from "@/components/ui/dialog";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { Disclosure, DisclosureContent } from "@/components/ui/disclosure";
import { ExpandableText } from "@/components/ui/expandable-text";
import { Input, SearchInput } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useOverlayEscapeFocus } from "@/hooks/useOverlayEscapeFocus";
import { mockBrowserFocus } from "./browser-focus";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { MAX_VISIBLE_TOASTS, PersistentToast, ThreadToastViewport, TOAST_ACTION_MS, TOAST_NOTICE_MS, ToastProvider, useToast, type ToastNotice } from "@/components/ui/toast";
import { ToggleButton } from "@/components/ui/toggle-button";

describe("tooltip", () => {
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

  it("shows help during keyboard navigation, not on a later focus restoration", () => {
    render(<Hints />);
    const first = screen.getByRole("button", { name: "First" });
    focusWithTab(first);
    expect(screen.getByRole("tooltip")).toHaveTextContent("First help");
    fireEvent.blur(first);
    fireEvent.focus(first);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("cancels pending hover on press, Escape and window blur without warming the next hint", () => {
    vi.useFakeTimers();
    render(<Hints />);
    const first = screen.getByRole("button", { name: "First" });
    const mouse = { pointerType: "mouse" };
    for (const cancel of [
      () => fireEvent.pointerDown(first, mouse),
      () => fireEvent.keyDown(document, { key: "Escape" }),
      () => fireEvent.blur(window),
    ]) {
      fireEvent.pointerMove(first, mouse);
      act(() => vi.advanceTimersByTime(800));
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      cancel();
      act(() => vi.advanceTimersByTime(200));
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    }
    fireEvent.pointerMove(first, { ...mouse, buttons: 1 });
    fireEvent.pointerMove(first, { pointerType: "touch" });
    act(() => vi.advanceTimersByTime(900));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.pointerMove(first, mouse);
    act(() => vi.advanceTimersByTime(900));
    expect(screen.getByRole("tooltip")).toHaveTextContent("First help");
  });

  it("does not revive a disabled hint without a fresh focus interaction", () => {
    const hint = (enabled: boolean) => <HoverHint enabled={enabled} content="Permission help"><button>Permission</button></HoverHint>;
    const { rerender } = render(hint(true));
    const trigger = screen.getByRole("button", { name: "Permission" });
    focusWithTab(trigger);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Permission help");
    rerender(hint(false));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    rerender(hint(true));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Permission" })).toBe(trigger);
    fireEvent.blur(trigger);
    focusWithTab(trigger);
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

      fireEvent.pointerLeave(first, { ...mouse, clientX: 14, clientY: 28 });
      fireEvent.pointerMove(document.body, { ...mouse, clientX: 14, clientY: 30 });
      fireEvent.pointerMove(tooltip, { ...mouse, clientX: 14, clientY: 44 });
      act(() => vi.advanceTimersByTime(500));
      expect(screen.getByRole("tooltip")).toHaveTextContent("First help");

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
        </TooltipProvider>,
      );

      const row = screen.getByRole("button", { name: "Preset row" });
      const title = screen.getByTestId("preset-title");
      const model = screen.getByTestId("preset-model");
      const budget = screen.getByTestId("preset-budget");

      setOverflowMetrics(title, 80, 120);
      setOverflowMetrics(model, 90, 120);
      setOverflowMetrics(budget, 50, 120);

      const mouse = { pointerType: "mouse" };

      fireEvent.focus(row);
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      fireEvent.blur(row);
      focusWithTab(row);
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      fireEvent.blur(row);

      fireEvent.pointerEnter(row, mouse);
      fireEvent.pointerMove(row, mouse);
      act(() => vi.advanceTimersByTime(900));
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      fireEvent.pointerLeave(row, mouse);
      expect(activeTargets).toBe(0);

      setOverflowMetrics(model, 240, 100);
      focusWithTab(row);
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

      setOverflowMetrics(title, 200, 100);
      notifyResize();
      expect(screen.getByRole("tooltip").textContent).toBe("Primary preset\nopenai-codex/gpt-6.1-sol");

      setOverflowMetrics(title, 80, 120);
      setOverflowMetrics(model, 90, 120);
      notifyResize();
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      expect(activeTargets).toBe(0);
      fireEvent.pointerLeave(row, mouse);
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

      fireEvent.pointerLeave(first, { ...mouse, clientX: 28, clientY: 25 });
      fireEvent.pointerEnter(short, { ...mouse, clientX: 38, clientY: 25 });
      fireEvent.pointerMove(short, { ...mouse, clientX: 38, clientY: 25 });
      expect(short).not.toHaveAttribute("data-hover-hint-trigger");
      expect(screen.getByRole("tooltip")).toHaveTextContent("First help");
      fireEvent.pointerLeave(short, { ...mouse, clientX: 58, clientY: 25 });

      fireEvent.pointerEnter(clipped, { ...mouse, clientX: 68, clientY: 25 });
      fireEvent.pointerMove(clipped, { ...mouse, clientX: 68, clientY: 25 });
      expect(first).toHaveAttribute("data-state", "closed");
      expect(clipped).toHaveAttribute("data-state", "instant-open");
      expect(clipped).toHaveAttribute("data-hover-hint-trigger", "");
      expect(screen.getByRole("tooltip")).toHaveTextContent("Clipped");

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

    focusWithTab(wrapper);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Restart gateway before changing");
    fireEvent.blur(wrapper);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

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

    focusWithTab(button);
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

  it("toggles SettingsHint cleanly on repeated touch taps and outside taps", () => {
    render(
      <TooltipProvider>
        <SettingsHint description="Detailed explanation">Setting label</SettingsHint>
        <button type="button">Outside</button>
      </TooltipProvider>,
    );

    const trigger = screen.getByRole("button", { name: "Setting label" });
    const icon = trigger.querySelector('svg[data-icon="help"]');
    expect(icon).toBeInTheDocument();
    expect(icon).toHaveAttribute("aria-hidden", "true");
    fireEvent.pointerDown(trigger, { pointerType: "touch" });
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.getByRole("tooltip")).toHaveTextContent("Detailed explanation");

    fireEvent.pointerDown(trigger, { pointerType: "touch" });
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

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
});

describe("combobox", () => {
  const OPTIONS = ["Alpha", "Beta", "Gamma"];

  function ComboboxHarness({ options = OPTIONS }: { options?: readonly string[] }) {
    const [open, setOpen] = useState(true);
    const [selected, setSelected] = useState("Beta");
    const navigation = useComboboxNavigation({
      open,
      values: options,
      selectedValue: selected,
      onSelect: setSelected,
      onClose: () => setOpen(false),
    });

    return (
      <>
        <input aria-label="Options" {...navigation.inputProps} />
        <button type="button" onClick={() => setOpen((current) => !current)}>
          {open ? "Close options" : "Open options"}
        </button>
        {open && options.length ? (
          <div {...navigation.listProps} aria-label="Available options">
            {options.map((option) => (
              <ComboboxOption key={option} {...navigation.getOptionProps(option)}>
                {option}
              </ComboboxOption>
            ))}
          </div>
        ) : null}
        <output aria-label="Selection">{selected}</output>
      </>
    );
  }

  describe("combobox navigation", () => {
    it("exposes listbox semantics, highlights the initial active option, keeps aria-selected bound to selectedValue, and preserves input focus on pointerdown", () => {
      render(<ComboboxHarness />);

      const input = screen.getByRole("combobox", { name: "Options" });
      const alpha = screen.getByRole("option", { name: "Alpha" });
      const beta = screen.getByRole("option", { name: "Beta" });
      const gamma = screen.getByRole("option", { name: "Gamma" });

      expect(input).toHaveAttribute("aria-expanded", "true");
      expect(beta).toHaveAttribute("aria-selected", "true");
      expect(beta).toHaveAttribute("data-highlighted", "");
      expect(alpha).toHaveAttribute("aria-selected", "false");
      expect(alpha).not.toHaveAttribute("data-highlighted");
      expect(input).toHaveAttribute("aria-activedescendant", beta.id);

      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(beta).toHaveAttribute("aria-selected", "true");
      expect(beta).not.toHaveAttribute("data-highlighted");
      expect(gamma).toHaveAttribute("aria-selected", "false");
      expect(gamma).toHaveAttribute("data-highlighted", "");
      expect(input).toHaveAttribute("aria-activedescendant", gamma.id);

      fireEvent.pointerMove(alpha, { pointerType: "mouse" });
      expect(beta).toHaveAttribute("aria-selected", "true");
      expect(alpha).toHaveAttribute("aria-selected", "false");
      expect(alpha).not.toHaveAttribute("data-highlighted");

      input.focus();
      expect(input).toHaveFocus();
      const pointerDown = createEvent.pointerDown(alpha, { pointerType: "mouse", button: 0 });
      fireEvent(alpha, pointerDown);
      expect(pointerDown.defaultPrevented).toBe(true);
      const mouseDown = createEvent.mouseDown(alpha, { button: 0 });
      fireEvent(alpha, mouseDown);
      expect(mouseDown.defaultPrevented).toBe(true);
      expect(input).toHaveFocus();

      fireEvent.keyDown(input, { key: "ArrowDown" });
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(gamma).toHaveAttribute("data-highlighted", "");
      fireEvent.keyDown(input, { key: "Enter" });

      expect(screen.getByRole("status", { name: "Selection" })).toHaveTextContent("Gamma");
      expect(gamma).toHaveAttribute("aria-selected", "true");
      expect(beta).toHaveAttribute("aria-selected", "false");
    });

    it("preserves native text editing keys", () => {
      render(<ComboboxHarness />);

      const input = screen.getByRole("combobox", { name: "Options" });
      for (const key of ["Home", "End"]) {
        const event = createEvent.keyDown(input, { key });
        fireEvent(input, event);
        expect(event.defaultPrevented).toBe(false);
      }
    });

    it("restores the selected option after closing without a selection", () => {
      render(<ComboboxHarness />);

      const input = screen.getByRole("combobox", { name: "Options" });
      fireEvent.keyDown(input, { key: "ArrowDown" });
      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.queryByRole("listbox", { name: "Available options" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Open options" }));

      const selectedOption = screen.getByRole("option", { name: "Beta" });
      expect(input).toHaveAttribute("aria-activedescendant", selectedOption.id);
      fireEvent.keyDown(input, { key: "Enter" });
      expect(screen.getByRole("status", { name: "Selection" })).toHaveTextContent("Beta");
    });

    it("collapses the combobox when no options are available", () => {
      render(<ComboboxHarness options={[]} />);

      const input = screen.getByRole("combobox", { name: "Options" });
      expect(input).toHaveAttribute("aria-expanded", "false");
      expect(input).not.toHaveAttribute("aria-controls");
      expect(input).not.toHaveAttribute("aria-activedescendant");

      const event = createEvent.keyDown(input, { key: "ArrowDown" });
      fireEvent(input, event);
      expect(event.defaultPrevented).toBe(false);
    });

  });
});

describe("dialog-drag", () => {
  const originalAnimate = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
  let finish: (() => void) | null = null;
  beforeEach(() => {
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: () => ({
      cancel: vi.fn(),
      set onfinish(callback: () => void) { finish = callback; },
    }) });
  });
  afterEach(() => {
    if (originalAnimate) Object.defineProperty(Element.prototype, "animate", originalAnimate);
    else Reflect.deleteProperty(Element.prototype, "animate");
    finish = null;
  });

  function pointer(target: HTMLElement, type: "pointerDown" | "pointerMove" | "pointerUp" | "pointerCancel" | "lostPointerCapture", y: number, id = 1) {
    fireEvent(target, createEvent[type](target, { pointerId: id, pointerType: "touch", isPrimary: id === 1, button: 0, clientY: y }));
  }
  function openDrawer() {
    render(<Dialog><DialogTrigger>Open drawer</DialogTrigger><DialogContent placement="bottom" aria-describedby={undefined}>
      <DialogTitle>Details</DialogTitle>
    </DialogContent></Dialog>);
    fireEvent.click(screen.getByRole("button", { name: "Open drawer" }));
    const drawer = screen.getByRole("dialog");
    Object.defineProperty(drawer, "offsetHeight", { configurable: true, value: 500 });
    return { drawer, handle: screen.getByRole("button", { name: "Close" }) };
  }

  describe("shared bottom dialog drag", () => {
    it.each(["pointerUp", "pointerCancel", "lostPointerCapture"] as const)("rebounds without click-through after %s", (end) => {
      const { drawer, handle } = openDrawer();
      pointer(handle, "pointerDown", 100);
      pointer(handle, "pointerMove", end === "pointerUp" ? 115 : 260);
      pointer(handle, end, end === "pointerUp" ? 115 : 260);
      fireEvent.click(handle, { detail: 1 });
      expect(screen.getByRole("dialog")).toBe(drawer);
      act(() => finish?.());
      expect(drawer.style.translate).toBe("0 0px");
      expect(screen.getByRole("dialog")).toBe(drawer);
      fireEvent.click(handle);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("ignores another touch ending over the handle while the first touch drags", () => {
      const { drawer, handle } = openDrawer();
      pointer(handle, "pointerDown", 100);
      pointer(handle, "pointerMove", 115);
      pointer(handle, "pointerDown", 115, 2);
      pointer(handle, "pointerUp", 200, 2);
      expect(finish).toBeNull();
      pointer(handle, "pointerMove", 120);
      expect(drawer.style.translate).toBe("0 20px");
      pointer(handle, "pointerCancel", 120);
      act(() => finish?.());
      expect(drawer.style.translate).toBe("0 0px");
    });
  });
});

describe("disclosure", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("shared disclosures", () => {
    it("releases disposable content only after all closing transitions finish", async () => {
      const closed = vi.fn();
      const { container, rerender } = render(<DisclosureContent open onExitComplete={closed}>Diff</DisclosureContent>);
      let finishHeight!: () => void;
      let finishOpacity!: () => void;
      const height = new Promise<void>((resolve) => { finishHeight = resolve; });
      const opacity = new Promise<void>((resolve) => { finishOpacity = resolve; });
      Object.defineProperty(container.firstElementChild, "getAnimations", {
        value: () => [{ finished: height }, { finished: opacity }],
      });
      rerender(<DisclosureContent open={false} onExitComplete={closed}>Diff</DisclosureContent>);
      expect(closed).not.toHaveBeenCalled();
      expect(container.firstElementChild).toHaveAttribute("inert");
      await act(async () => { finishHeight(); });
      expect(closed).not.toHaveBeenCalled();
      await act(async () => { finishOpacity(); });
      expect(closed).toHaveBeenCalledOnce();
    });

    it.each(["reopen", "unmount"])("does not release content after %s interrupts a close", async (action) => {
      const closed = vi.fn();
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      const { container, rerender, unmount } = render(<DisclosureContent open onExitComplete={closed}>Diff</DisclosureContent>);
      Object.defineProperty(container.firstElementChild, "getAnimations", { value: () => [{ finished }] });
      rerender(<DisclosureContent open={false} onExitComplete={closed}>Diff</DisclosureContent>);
      if (action === "reopen") rerender(<DisclosureContent open onExitComplete={closed}>Diff</DisclosureContent>);
      else unmount();
      await act(async () => { finish(); });
      expect(closed).not.toHaveBeenCalled();
    });

    it("finishes immediately without motion and also handles a cancelled transition", async () => {
      const closed = vi.fn();
      const { container, rerender } = render(<DisclosureContent open onExitComplete={closed}>Diff</DisclosureContent>);
      const animations = vi.fn((): Array<{ finished: Promise<void> }> => []);
      Object.defineProperty(container.firstElementChild, "getAnimations", { value: animations });
      rerender(<DisclosureContent open={false} onExitComplete={closed}>Diff</DisclosureContent>);
      expect(closed).toHaveBeenCalledOnce();
      rerender(<DisclosureContent open onExitComplete={closed}>Diff</DisclosureContent>);
      let cancel!: () => void;
      const finished = new Promise<void>((_resolve, reject) => { cancel = () => reject(new Error("motion disabled")); });
      animations.mockReturnValue([{ finished }]);
      rerender(<DisclosureContent open={false} onExitComplete={closed}>Diff</DisclosureContent>);
      await act(async () => { cancel(); });
      expect(closed).toHaveBeenCalledTimes(2);
    });

    it("animates both ways without discarding form drafts, and hides collapsed controls", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      render(<Disclosure summary="More details"><input aria-label="Draft" defaultValue="initial" /></Disclosure>);
      const toggle = screen.getByRole("button", { name: "More details" });
      const content = document.getElementById(toggle.getAttribute("aria-controls")!)!;
      expect(content).toHaveClass("inline-disclosure");
      expect(content).toHaveAttribute("data-state", "closed");
      expect(content).toHaveAttribute("inert");
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();

      toggle.focus();
      await user.keyboard("{Enter}");
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(content).not.toHaveAttribute("inert");
      const input = screen.getByRole("textbox", { name: "Draft" });
      await user.clear(input);
      await user.type(input, "unsaved draft");
      await user.click(toggle);
      expect(toggle).toHaveFocus();
      expect(content).toHaveAttribute("data-state", "closed");
      expect(content).toHaveAttribute("aria-hidden", "true");
      expect(content).toHaveAttribute("inert");
      expect(input).toBeInTheDocument();
      await user.keyboard(" ");
      expect(screen.getByRole("textbox", { name: "Draft" })).toBe(input);
      expect(input).toHaveValue("unsaved draft");
    });

    it("keeps independent IDs and handles rapid reversals without timers or stale closing state", () => {
      render(<><Disclosure summary="First">One</Disclosure><Disclosure summary="Second">Two</Disclosure></>);
      const first = screen.getByRole("button", { name: "First" });
      const second = screen.getByRole("button", { name: "Second" });
      expect(first.getAttribute("aria-controls")).not.toBe(second.getAttribute("aria-controls"));
      const content = document.getElementById(first.getAttribute("aria-controls")!)!;
      for (let index = 0; index < 7; index++) fireEvent.click(first);
      expect(content).toHaveAttribute("data-state", "open");
      expect(second).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(first);
      expect(content).toHaveAttribute("data-state", "closed");
    });
  });

  describe("expandable text", () => {
    it("measures natural text height, handles resize and content changes, and preserves one text node", () => {
      let fullHeight = 280;
      let resize: ResizeObserverCallback | undefined;
      const disconnect = vi.fn();
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => fullHeight);
      const getStyle = window.getComputedStyle.bind(window);
      vi.spyOn(window, "getComputedStyle").mockImplementation((node) => node.tagName === "P"
        ? { lineHeight: "20px" } as CSSStyleDeclaration : getStyle(node));
      vi.stubGlobal("ResizeObserver", class {
        constructor(callback: ResizeObserverCallback) { resize = callback; }
        observe() {}
        disconnect = disconnect;
      });
      const { container, rerender, unmount } = render(
        <ExpandableText lines={6} expanded={false}>Long instructions</ExpandableText>,
      );
      const viewport = container.firstElementChild!;
      const text = screen.getByText("Long instructions");
      expect(viewport).toHaveStyle({ height: "120px" });
      rerender(<ExpandableText lines={6} expanded>Long instructions</ExpandableText>);
      expect(viewport).toHaveStyle({ height: "280px" });
      expect(screen.getByText("Long instructions")).toBe(text);
      fullHeight = 380;
      act(() => resize?.([], {} as ResizeObserver));
      expect(viewport).toHaveStyle({ height: "380px" });
      rerender(<ExpandableText lines={6} expanded={false}>Long instructions</ExpandableText>);
      expect(viewport).toHaveStyle({ height: "120px" });
      fullHeight = 40;
      rerender(<ExpandableText lines={6} expanded={false}>Short replacement</ExpandableText>);
      expect(viewport).toHaveStyle({ height: "40px" });
      expect(container.querySelectorAll("p")).toHaveLength(1);
      unmount();
      expect(disconnect).toHaveBeenCalled();
    });
  });
});

describe("form-controls", () => {
  describe("form control focus styles", () => {
    it.each([
      ["input", <Input aria-label="input" />],
      ["search", <SearchInput aria-label="search" />],
      ["textarea", <Textarea aria-label="textarea" />],
    ])("uses the shared glass field treatment for the %s", (label, control) => {
      render(control);
      expect(screen.getByLabelText(label)).toHaveClass("glass-field", "motion-reduce:transition-none");
    });
  });
});

describe("popover-escape-focus", () => {
  let restoreBrowserFocus: () => void;
  beforeEach(() => { restoreBrowserFocus = mockBrowserFocus(); });
  afterEach(() => restoreBrowserFocus());

  function FocusFixture({ override = false }: { override?: boolean }) {
    const escapeFocus = useOverlayEscapeFocus();
    const destination = useRef<HTMLInputElement>(null);
    return <>
      <input aria-label="Editing field" />
      <Popover><PopoverTrigger asChild><button {...escapeFocus.triggerProps}>Open information</button></PopoverTrigger>
        <PopoverContent {...escapeFocus.contentProps} onCloseAutoFocus={(event) => {
          if (override) { event.preventDefault(); destination.current?.focus(); }
          escapeFocus.contentProps.onCloseAutoFocus(event);
        }}><input aria-label="Popover field" /></PopoverContent>
      </Popover>
      <input ref={destination} aria-label="Destination field" />
    </>;
  }

  it("returns pointer-open / Escape to the interrupted editing field", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<FocusFixture />);
    const editor = screen.getByRole("textbox", { name: "Editing field" });
    await user.click(editor);
    await user.click(screen.getByRole("button", { name: "Open information" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(editor).toHaveFocus());
  });

  it("returns keyboard-open / Escape to the trigger", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<FocusFixture />);
    await user.tab();
    await user.tab();
    const trigger = screen.getByRole("button", { name: "Open information" });
    expect(trigger).toHaveFocus();
    await user.keyboard("{Enter}{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("leaves outside-click focus with the clicked field", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<FocusFixture />);
    await user.click(screen.getByRole("textbox", { name: "Editing field" }));
    await user.click(screen.getByRole("button", { name: "Open information" }));
    const destination = screen.getByRole("textbox", { name: "Destination field" });
    await user.click(destination);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(destination).toHaveFocus();
  });

  it("honors a caller's explicit close-focus handoff", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<FocusFixture override />);
    await user.click(screen.getByRole("textbox", { name: "Editing field" }));
    await user.click(screen.getByRole("button", { name: "Open information" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Destination field" })).toHaveFocus());
  });
});

describe("segmented-control", () => {
  function setGeometry(
    item: HTMLElement,
    geometry: { left: number; top?: number; width: number; height?: number },
  ) {
    Object.defineProperties(item, {
      offsetLeft: { configurable: true, value: geometry.left },
      offsetTop: { configurable: true, value: geometry.top ?? 4 },
      offsetWidth: { configurable: true, value: geometry.width },
      offsetHeight: { configurable: true, value: geometry.height ?? 24 },
    });
  }

  function Example({
    mode = "buttons",
  }: {
    mode?: "buttons" | "tabs" | "radio";
  }) {
    const [value, setValue] = useState("summary");
    return (
      <SegmentedControl
        value={value}
        mode={mode}
        ariaLabel="File edit display"
        options={[
          { value: "summary", label: "Summary" },
          { value: "diff", label: "Diff" },
          { value: "collapsed", label: "Collapsed diff" },
        ]}
        onChange={setValue}
      />
    );
  }

  describe("SegmentedControl", () => {
    it("moves one shared indicator while the segment labels stay in place", () => {
      const { container } = render(<Example />);
      const summary = screen.getByRole("button", { name: "Summary" });
      const diff = screen.getByRole("button", { name: "Diff" });
      const collapsed = screen.getByRole("button", { name: "Collapsed diff" });
      setGeometry(summary, { left: 4, width: 64 });
      setGeometry(diff, { left: 72, width: 48 });
      setGeometry(collapsed, { left: 124, width: 92 });

      fireEvent(window, new Event("resize"));
      const indicator = container.querySelector<HTMLElement>(
        "[data-segmented-control-indicator]",
      );
      expect(indicator).not.toBeNull();
      expect(indicator).toHaveStyle({
        top: "4px",
        width: "64px",
        height: "24px",
      });
      expect(indicator?.style.translate).toBe("4px 0");
      expect(indicator?.style.scale).toBe("1 1");
      expect(indicator).toHaveAttribute("aria-hidden", "true");
      expect(indicator).toHaveAttribute("data-animate", "false");

      fireEvent.click(diff);

      expect(indicator).toHaveStyle({ width: "64px" });
      expect(indicator?.style.translate).toBe("72px 0");
      expect(indicator?.style.scale).toBe("0.75 1");
      expect(indicator).toHaveAttribute("data-animate", "true");
      expect(summary).toHaveAttribute("aria-pressed", "false");
      expect(diff).toHaveAttribute("aria-pressed", "true");

      fireEvent(window, new Event("resize"));
      expect(indicator).toHaveStyle({ width: "64px" });
      setGeometry(diff, { left: 72, width: 96 });
      fireEvent(window, new Event("resize"));
      expect(indicator).toHaveStyle({ width: "96px" });
      expect(indicator?.style.scale).toBe("1 1");
      expect(indicator).toHaveAttribute("data-animate", "false");
    });

    it("uses roving focus and arrow-key activation for tabs", () => {
      const onChange = vi.fn();
      render(
        <SegmentedControl
          value="summary"
          mode="tabs"
          ariaLabel="Views"
          options={[
            { value: "summary", label: "Summary" },
            { value: "diff", label: "Diff" },
          ]}
          onChange={onChange}
        />,
      );
      const summary = screen.getByRole("tab", { name: "Summary" });
      const diff = screen.getByRole("tab", { name: "Diff" });
      expect(summary).toHaveAttribute("tabindex", "0");
      expect(diff).toHaveAttribute("tabindex", "-1");

      summary.focus();
      fireEvent.keyDown(summary, { key: "ArrowRight" });

      expect(onChange).toHaveBeenCalledWith("diff");
      expect(diff).toHaveFocus();
    });

    it("exposes one checked radio and moves selection and focus with the keyboard", () => {
      render(<Example mode="radio" />);
      const summary = screen.getByRole("radio", { name: "Summary" });
      const diff = screen.getByRole("radio", { name: "Diff" });
      expect(summary).toBeChecked();
      expect(summary).toHaveAttribute("tabindex", "0");
      expect(diff).toHaveAttribute("tabindex", "-1");

      summary.focus();
      fireEvent.keyDown(summary, { key: "ArrowRight" });
      expect(diff).toBeChecked();
      expect(diff).toHaveFocus();
      expect(summary).not.toBeChecked();
      fireEvent.keyDown(diff, { key: "Home" });
      expect(summary).toBeChecked();
      expect(summary).toHaveFocus();
    });

    it("keeps label clipping inside an inner span so option buttons do not clip coarse touch targets", () => {
      render(<Example mode="tabs" />);
      for (const tab of screen.getAllByRole("tab")) {
        expect(tab).toHaveClass("segmented-control-option");
        expect(tab).not.toHaveClass("truncate", "overflow-hidden", "overflow-x-clip");
        const label = tab.firstElementChild;
        expect(label?.tagName).toBe("SPAN");
        expect(label).toHaveClass("overflow-x-clip", "text-ellipsis");
      }
    });

    it("reverses horizontal ArrowLeft/ArrowRight navigation in RTL while preserving Home/End, vertical radio keys, and combobox caret keys", () => {
      const previousDir = document.documentElement.dir;
      try {
        document.documentElement.dir = "rtl";
        const onTabChange = vi.fn();
        render(
          <SegmentedControl
            value="summary"
            mode="tabs"
            ariaLabel="RTL Views"
            options={[
              { value: "summary", label: "Summary" },
              { value: "diff", label: "Diff" },
              { value: "collapsed", label: "Collapsed" },
            ]}
            onChange={onTabChange}
          />,
        );
        const summary = screen.getByRole("tab", { name: "Summary" });
        const diff = screen.getByRole("tab", { name: "Diff" });
        const collapsed = screen.getByRole("tab", { name: "Collapsed" });

        summary.focus();
        fireEvent.keyDown(summary, { key: "ArrowLeft" });
        expect(onTabChange).toHaveBeenLastCalledWith("diff");
        expect(diff).toHaveFocus();

        fireEvent.keyDown(summary, { key: "ArrowRight" });
        expect(onTabChange).toHaveBeenLastCalledWith("collapsed");
        expect(collapsed).toHaveFocus();
        cleanup();

        render(<Example mode="radio" />);
        const rSummary = screen.getByRole("radio", { name: "Summary" });
        const rDiff = screen.getByRole("radio", { name: "Diff" });
        const rCollapsed = screen.getByRole("radio", { name: "Collapsed diff" });
        rSummary.focus();
        fireEvent.keyDown(rSummary, { key: "ArrowLeft" });
        expect(rDiff).toBeChecked();
        expect(rDiff).toHaveFocus();
        fireEvent.keyDown(rDiff, { key: "ArrowRight" });
        expect(rSummary).toBeChecked();
        expect(rSummary).toHaveFocus();
        fireEvent.keyDown(rSummary, { key: "ArrowDown" });
        expect(rDiff).toBeChecked();
        fireEvent.keyDown(rDiff, { key: "End" });
        expect(rCollapsed).toBeChecked();
        fireEvent.keyDown(rCollapsed, { key: "Home" });
        expect(rSummary).toBeChecked();
        cleanup();

        render(<div dir="ltr"><Example mode="radio" /></div>);
        const ltrSummary = screen.getByRole("radio", { name: "Summary" });
        const ltrDiff = screen.getByRole("radio", { name: "Diff" });
        ltrSummary.focus();
        fireEvent.keyDown(ltrSummary, { key: "ArrowRight" });
        expect(ltrDiff).toBeChecked();

        const preventDefault = vi.fn();
        expect(moveOption({ key: "ArrowLeft", preventDefault } as unknown as KeyboardEvent, 0, 3, "combobox")).toBeUndefined();
        expect(moveOption({ key: "ArrowRight", preventDefault } as unknown as KeyboardEvent, 0, 3, "combobox")).toBeUndefined();
        expect(preventDefault).not.toHaveBeenCalled();
        expect(moveOption({ key: "ArrowDown", preventDefault } as unknown as KeyboardEvent, 0, 3, "combobox")).toBe(1);
        expect(preventDefault).toHaveBeenCalledOnce();
      } finally {
        document.documentElement.dir = previousDir;
      }
    });

    it("uses logical RTL positioning for NumberInput, ReadOnlyRow, SidebarPanel, and range slider track fill", () => {
      const { container } = render(
        <>
          <NumberInput value={120} min={0} max={500} suffix="ms" onChange={vi.fn()} />
          <ReadOnlyRow title="Host" value="127.0.0.1" />
          <SidebarPanel open width={320} floating aria-label="Details">
            <span>Body</span>
          </SidebarPanel>
        </>,
      );

      const spinbutton = screen.getByRole("spinbutton");
      expect(spinbutton).toHaveClass("pe-12");
      expect(spinbutton).not.toHaveClass("pr-12");
      const suffix = screen.getByText("ms");
      expect(suffix).toHaveClass("end-3");
      expect(suffix).not.toHaveClass("right-3");

      const readOnlyVal = screen.getByText("127.0.0.1");
      expect(readOnlyVal).toHaveClass("text-start", "sm:text-end");
      expect(readOnlyVal).not.toHaveClass("text-left", "sm:text-right");

      const panel = screen.getByRole("complementary", { name: "Details" });
      expect(panel).toHaveClass("end-2");
      expect(panel).not.toHaveClass("right-2");
      expect(panel.firstElementChild).toHaveClass("end-2", "rtl:-translate-x-3");
      expect(panel.firstElementChild).not.toHaveClass("right-2");
      expect(container).toBeTruthy();

      const appearanceSettingsCss = readFileSync(resolve(process.cwd(), "src/components/settings/overview/appearance-settings.css"), "utf8");
      const workbenchLayoutCss = readFileSync(resolve(process.cwd(), "src/components/workbench/workbench-layout.css"), "utf8");
      expect(appearanceSettingsCss).toContain("--slider-track-direction: to right");
      expect(appearanceSettingsCss).toContain('[dir="rtl"] .background-blur-control');
      expect(appearanceSettingsCss).toContain("--slider-track-direction: to left");
      expect(appearanceSettingsCss).toContain("linear-gradient(var(--slider-track-direction)");
      expect(appearanceSettingsCss).toContain("inset-inline-end: 10px");
      expect(appearanceSettingsCss).toContain("margin-inline-end: auto");
      expect(workbenchLayoutCss).toMatch(/\.file-preview-content\s*\{[^}]*inset-inline-start:\s*0\.5rem;[^}]*inset-inline-end:\s*auto;/s);
    });
  });
});

describe("sheet", () => {
  describe("sheet close button", () => {
    it("reserves the focus ring for keyboard navigation and restores focus after closing", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      render(<Sheet>
        <SheetTrigger>Open details</SheetTrigger>
        <SheetContent>
          <SheetTitle>Task details</SheetTitle>
          <SheetDescription>Delegated task</SheetDescription>
        </SheetContent>
      </Sheet>);

      const trigger = screen.getByRole("button", { name: "Open details" });
      await user.click(trigger);
      const dialog = screen.getByRole("dialog", { name: "Task details" });
      const close = within(dialog).getByRole("button", { name: "Close" });
      expect(close).toHaveClass("end-2", "focus-visible:ring-2", "focus-visible:ring-ring", "focus-visible:ring-offset-2");
      expect(close).not.toHaveClass("focus:ring-2", "right-2");

      await user.click(close);
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("anchors bottom sheets to the visual viewport and caps max-height when a virtual keyboard shrinks it", () => {
      render(
        <Sheet open>
          <SheetContent side="bottom">
            <SheetTitle>Providers</SheetTitle>
            <SheetDescription>Configure provider</SheetDescription>
          </SheetContent>
        </Sheet>,
      );

      const dialog = screen.getByRole("dialog", { name: "Providers" });
      expect(dialog).toHaveClass("bottom-0", "mt-auto", "overflow-y-auto");
      expect(dialog.style.maxHeight).toBe("min(85dvh, var(--app-viewport-height, 100dvh))");
      expect(dialog.parentElement).toHaveClass(
        "top-[var(--app-viewport-top,0px)]",
        "h-[var(--app-viewport-height,100%)]",
        "bottom-auto",
      );
    });
  });
});

describe("toast", () => {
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
    expect(threadViewport).toHaveClass("z-[89]");
    expect(within(threadViewport).getByRole("status", { hidden: true })).toHaveTextContent("Pane notice");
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

  it("pauses a timed Undo toast while held by a touch pointer and resumes on pointerup or pointercancel", () => {
    vi.useFakeTimers();
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const undo = vi.fn();
    const expire = vi.fn();
    try {
      render(
        <Trigger
          notice={{
            tone: "pending",
            message: "Deleting task",
            detail: "PR watch",
            action: { label: "Undo", run: undo },
            onExpire: expire,
          }}
        />,
        { wrapper: ToastProvider },
      );

      const show = () => fireEvent.click(screen.getByText("Show"));

      // 1. Touch hold on toast card pauses countdown, lifting outside on window resumes with remaining time.
      show();
      const card = screen.getByRole("status").closest(".toast-card") as HTMLElement;
      expect(card.style.getPropertyValue("--toast-play-state")).toBe("running");
      act(() => vi.advanceTimersByTime(3_000));
      fireEvent.pointerEnter(card, { pointerType: "touch", pointerId: 1 });
      fireEvent.pointerDown(card, { pointerType: "touch", pointerId: 1 });
      expect(card.style.getPropertyValue("--toast-play-state")).toBe("paused");
      act(() => vi.advanceTimersByTime(TOAST_ACTION_MS + 1));
      expect(expire).not.toHaveBeenCalled();
      expect(card).toBeInTheDocument();

      fireEvent.pointerUp(window, { pointerType: "touch", pointerId: 1 });
      expect(card.style.getPropertyValue("--toast-play-state")).toBe("running");
      act(() => vi.advanceTimersByTime(TOAST_ACTION_MS - 3_001));
      expect(expire).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(2));
      expect(expire).toHaveBeenCalledTimes(1);

      // 2. Touch cancel resumes countdown, while mouse hover keeps the toast paused independently.
      show();
      const secondCard = screen.getByRole("status").closest(".toast-card") as HTMLElement;
      fireEvent.pointerEnter(secondCard, { pointerType: "mouse", pointerId: 2 });
      fireEvent.pointerDown(secondCard, { pointerType: "touch", pointerId: 3 });
      fireEvent.pointerCancel(secondCard, { pointerType: "touch", pointerId: 3 });
      fireEvent.pointerLeave(secondCard, { pointerType: "touch", pointerId: 3 });
      expect(secondCard.style.getPropertyValue("--toast-play-state")).toBe("paused");
      act(() => vi.advanceTimersByTime(TOAST_ACTION_MS + 1));
      expect(expire).toHaveBeenCalledTimes(1);

      fireEvent.pointerLeave(secondCard, { pointerType: "mouse", pointerId: 2 });
      expect(secondCard.style.getPropertyValue("--toast-play-state")).toBe("running");
      act(() => vi.advanceTimersByTime(TOAST_ACTION_MS + 1));
      expect(expire).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("pauses a 3s timed toast with details on hover and while its details popover is open", () => {
    vi.useFakeTimers();
    const expire = vi.fn();
    render(
      <Trigger
        notice={{
          tone: "info",
          message: "Sync completed with warnings",
          details: { label: "Details", render: () => <div>Diagnostics body</div> },
          onExpire: expire,
        }}
      />,
      { wrapper: ToastProvider },
    );

    fireEvent.click(screen.getByText("Show"));
    const card = screen.getByRole("status").closest(".toast-card") as HTMLElement;
    expect(card).toHaveAttribute("data-toast-timed", "true");
    expect(card.style.getPropertyValue("--toast-play-state")).toBe("running");

    fireEvent.pointerEnter(card, { pointerType: "mouse" });
    expect(card.style.getPropertyValue("--toast-play-state")).toBe("paused");
    act(() => vi.advanceTimersByTime(TOAST_NOTICE_MS + 500));
    expect(expire).not.toHaveBeenCalled();

    fireEvent.pointerLeave(card);
    expect(card.style.getPropertyValue("--toast-play-state")).toBe("running");

    const detailsBtn = screen.getByRole("button", { name: "Details" });
    fireEvent.click(detailsBtn);
    fireEvent.blur(detailsBtn);
    expect(screen.getByText("Diagnostics body")).toBeVisible();
    expect(card.style.getPropertyValue("--toast-play-state")).toBe("paused");
    act(() => vi.advanceTimersByTime(TOAST_NOTICE_MS * 2));
    expect(expire).not.toHaveBeenCalled();
    expect(screen.getByText("Diagnostics body")).toBeVisible();

    fireEvent.click(detailsBtn);
    fireEvent.blur(detailsBtn);
    expect(screen.queryByText("Diagnostics body")).toBeNull();
    expect(card.style.getPropertyValue("--toast-play-state")).toBe("running");
    act(() => vi.advanceTimersByTime(TOAST_NOTICE_MS + 1));
    expect(expire).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("wraps timed action toast messages across lines and keeps persistent toasts unclamped", () => {
    function WrappingHarness() {
      const show = useToast();
      return <>
        <button
          type="button"
          onClick={() => show?.({
            tone: "pending",
            message: "Topic will be deleted",
            detail: "Research notes: cross-platform layout and keyboard accessibility verification",
            action: { label: "Undo", run: vi.fn() },
          })}
        >
          Show timed
        </button>
        <ThreadToastViewport>
          <PersistentToast tone="error" message="Detailed persistent error message that wraps freely" />
        </ThreadToastViewport>
      </>;
    }

    render(<WrappingHarness />, { wrapper: ToastProvider });
    fireEvent.click(screen.getByRole("button", { name: "Show timed" }));

    const timedStatus = screen.getByRole("status");
    expect(timedStatus).not.toHaveClass("truncate");
    expect(timedStatus).toHaveClass("whitespace-normal", "break-words", "line-clamp-3");

    const persistentAlert = screen.getByRole("alert");
    expect(persistentAlert).not.toHaveClass("truncate");
    expect(persistentAlert).not.toHaveClass("line-clamp-3");
    expect(persistentAlert).toHaveClass("whitespace-normal", "break-words");
  });

  it("caps visible toasts during bursts while preserving queued persistent errors and expiry callbacks", () => {
    vi.useFakeTimers();
    const expiredIds: number[] = [];
    function BurstHarness() {
      const show = useToast();
      return <>
        <button
          type="button"
          onClick={() => {
            for (let i = 1; i <= 6; i++) show?.({ tone: "info", message: `Notice ${i}` });
          }}
        >
          Burst info
        </button>
        <button
          type="button"
          onClick={() => {
            for (let i = 1; i <= 5; i++) show?.({ tone: "error", message: `Failure ${i}` });
          }}
        >
          Burst errors
        </button>
        <button
          type="button"
          onClick={() => {
            for (let i = 1; i <= 4; i++) {
              show?.({
                tone: "pending",
                message: `Delete ${i}`,
                action: { label: "Undo", run: vi.fn() },
                onExpire: () => expiredIds.push(i),
              });
            }
          }}
        >
          Burst undo
        </button>
      </>;
    }

    render(<BurstHarness />, { wrapper: ToastProvider });

    fireEvent.click(screen.getByRole("button", { name: "Burst info" }));
    expect(screen.getAllByRole("status")).toHaveLength(MAX_VISIBLE_TOASTS);
    expect(screen.queryByText("Notice 1")).toBeNull();
    expect(screen.getByText("Notice 4")).toBeVisible();
    expect(screen.getByText("Notice 6")).toBeVisible();
    act(() => vi.advanceTimersByTime(TOAST_NOTICE_MS + 1));
    expect(screen.queryByRole("status")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Burst errors" }));
    expect(screen.getAllByRole("alert")).toHaveLength(MAX_VISIBLE_TOASTS);
    expect(screen.queryByText("Failure 2")).toBeNull();
    expect(screen.getByText("Failure 5")).toBeVisible();
    const dismissButtons = screen.getAllByRole("button", { name: "Dismiss" });
    fireEvent.click(dismissButtons[dismissButtons.length - 1]);
    expect(screen.getAllByRole("alert")).toHaveLength(MAX_VISIBLE_TOASTS);
    expect(screen.getByText("Failure 2")).toBeVisible();
    while (screen.queryAllByRole("button", { name: "Dismiss" }).length > 0) {
      fireEvent.click(screen.getAllByRole("button", { name: "Dismiss" })[0]);
    }

    fireEvent.click(screen.getByRole("button", { name: "Burst undo" }));
    expect(screen.getAllByRole("status")).toHaveLength(MAX_VISIBLE_TOASTS);
    expect(expiredIds).toEqual([]);
    act(() => vi.advanceTimersByTime(TOAST_ACTION_MS + 1));
    expect(expiredIds).toEqual([2, 3, 4]);
    expect(screen.getByText("Delete 1")).toBeVisible();
    act(() => vi.advanceTimersByTime(TOAST_ACTION_MS + 1));
    expect(expiredIds).toEqual([2, 3, 4, 1]);
  });

  it("captures pointer events on non-interactive PersistentToast cards while keeping the viewport pass-through", () => {
    function PointerHarness() {
      const show = useToast();
      return <>
        <button type="button" onClick={() => show?.({ tone: "success", message: "Copied" })}>Show plain</button>
        <ThreadToastViewport>
          <PersistentToast tone="info" message="Reconnecting to local gateway..." />
        </ThreadToastViewport>
      </>;
    }

    render(<PointerHarness />, { wrapper: ToastProvider });
    const persistentCard = screen.getByText("Reconnecting to local gateway...").closest(".toast-card") as HTMLElement;
    const viewport = persistentCard.closest("[data-toast-viewport='thread']") as HTMLElement;
    expect(viewport).toHaveClass("pointer-events-none");
    expect(persistentCard).toHaveAttribute("data-toast-timed", "false");
    expect(persistentCard).toHaveClass("pointer-events-auto");
    expect(persistentCard).not.toHaveClass("toast-card-interactive");

    fireEvent.click(screen.getByRole("button", { name: "Show plain" }));
    const plainCard = screen.getByText("Copied").closest(".toast-card") as HTMLElement;
    expect(plainCard).toHaveAttribute("data-toast-timed", "true");
    expect(plainCard).not.toHaveClass("pointer-events-auto");
  });
});

describe("toggle-button", () => {
  describe("ToggleButton", () => {
    it("uses shared theme colors and compact dimensions in both states", () => {
      const onChange = vi.fn();
      const { rerender } = render(
        <ToggleButton checked label="Feature" onChange={onChange} />,
      );
      const toggle = screen.getByRole("switch", { name: "Feature" });
      expect(toggle).toBeChecked();
      expect(toggle).toHaveClass("h-5", "w-9", "bg-foreground", "after:h-11", "after:w-11");
      expect(toggle.firstElementChild).toHaveClass(
        "h-4",
        "w-4",
        "bg-background",
        "translate-x-[16px]",
        "rtl:-translate-x-[16px]",
        "rtl:origin-left",
      );

      fireEvent.click(toggle);
      expect(onChange).toHaveBeenLastCalledWith(false);
      rerender(<ToggleButton checked={false} label="Feature" onChange={onChange} />);
      expect(toggle).not.toBeChecked();
      expect(toggle).toHaveClass("h-5", "w-9", "bg-muted-foreground/25");
      expect(toggle).not.toHaveClass("bg-foreground");
      expect(toggle.firstElementChild).toHaveClass("translate-x-0", "rtl:origin-right");
      fireEvent.click(toggle);
      expect(onChange).toHaveBeenLastCalledWith(true);
    });

    it.each([false, true])("does not toggle while disabled (checked=%s)", (checked) => {
      const onChange = vi.fn();
      render(<ToggleButton checked={checked} disabled label="Feature" onChange={onChange} />);
      const toggle = screen.getByRole("switch", { name: "Feature" });
      expect(toggle).toBeDisabled();
      expect(toggle).toHaveClass(checked ? "bg-foreground" : "bg-muted-foreground/25", "opacity-60");
      fireEvent.click(toggle);
      expect(onChange).not.toHaveBeenCalled();
    });

    it("keeps accessible labeling, keyboard activation, and button semantics", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const onChange = vi.fn();
      const onSubmit = vi.fn((event) => event.preventDefault());
      render(
        <form onSubmit={onSubmit}>
          <p id="toggle-help">Enable this feature.</p>
          <ToggleButton
            id="feature-toggle"
            checked={false}
            label="Feature"
            ariaLabel="Enable feature"
            aria-describedby="toggle-help"
            aria-invalid
            onChange={onChange}
          />
        </form>,
      );
      const toggle = screen.getByRole("switch", { name: "Enable feature" });
      expect(toggle).toHaveAttribute("id", "feature-toggle");
      expect(toggle).toHaveAccessibleDescription("Enable this feature.");
      expect(toggle).toHaveAttribute("aria-invalid", "true");
      await user.tab();
      expect(toggle).toHaveFocus();
      await user.keyboard(" ");
      await user.keyboard("{Enter}");
      expect(onChange.mock.calls).toEqual([[true], [true]]);
      expect(onSubmit).not.toHaveBeenCalled();
    });
  });
});
