import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { ThinkingReasoningShell } from "@/components/thread/activity/ThinkingReasoningShell";

function renderShell(expanded: boolean) {
  return render(
    <ThinkingReasoningShell
      active={false}
      expanded={expanded}
      label="Thought"
      onToggle={vi.fn()}
    >
      <button type="button">Hidden action</button>
    </ThinkingReasoningShell>,
  );
}

describe("ThinkingReasoningShell", () => {
  it("keeps the same header and content layout when live activity completes", () => {
    const shell = (active: boolean) => (
      <ThinkingReasoningShell active={active} expanded label={active ? "Working" : "Worked"}
        collapseLabel="Collapse activity details" onToggle={vi.fn()}>
        <p>A processing step</p>
      </ThinkingReasoningShell>
    );
    const view = render(shell(true));
    const button = screen.getByRole("button", { name: "Working, Collapse activity details" });
    const content = screen.getByTestId("agent-activity-content");
    const headerClass = button.className;
    const contentClass = content.className;
    const activitySvg = button.querySelector("svg");
    expect(activitySvg).toHaveAttribute("data-icon", "trajectory-mini-graph");
    expect(activitySvg?.querySelector("circle.trajectory-node-pulse")).toBeInTheDocument();
    expect(screen.getByText("Working")).toHaveAttribute("data-sheen-text", "Working");
    expect(view.container.firstElementChild).toHaveAttribute("data-state", "thinking");

    view.rerender(shell(false));

    expect(screen.getByRole("button", { name: "Worked, Collapse activity details" })).toBe(button);
    expect(button.querySelector("circle.trajectory-node-pulse")).toBeNull();
    expect(view.container.firstElementChild).toHaveAttribute("data-state", "done");
    expect(screen.getByText("Worked")).toHaveClass("text-foreground/80");
    expect(screen.getByText("Worked")).not.toHaveAttribute("data-sheen-text");
    expect(button.className).toBe(headerClass);
    expect(screen.getByTestId("agent-activity-content")).toBe(content);
    expect(content.className).toBe(contentClass);
  });

  it("aligns the waiting status with the disclosure shown when details arrive", () => {
    const shell = (hasDetails: boolean) => (
      <ThinkingReasoningShell active expanded hasDetails={hasDetails} label="Working"
        onToggle={vi.fn()}><p>A processing step</p></ThinkingReasoningShell>
    );
    const view = render(shell(false));
    const status = screen.getByRole("status", { name: "Working" });
    expect(status).toHaveClass("touch-target", "h-7", "px-1.5");
    expect(status.querySelector("svg")).toHaveAttribute("data-icon", "trajectory-mini-graph");
    expect(screen.getByText("Working")).toHaveAttribute("data-sheen-text", "Working");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();

    view.rerender(shell(true));
    expect(screen.getByRole("button", { name: "Working" })).toHaveClass(...status.classList);
    expect(screen.getByText("Working")).toHaveAttribute("data-sheen-text", "Working");
  });

  it("mounts details on first expansion and preserves their state across folding", () => {
    const mounted = vi.fn();
    function Details() {
      const [count, setCount] = useState(() => { mounted(); return 0; });
      return <button onClick={() => setCount(count + 1)}>Count {count}</button>;
    }
    const shell = (expanded: boolean) => (
      <ThinkingReasoningShell active={false} expanded={expanded} label="Thought"
        onToggle={() => {}}><Details /></ThinkingReasoningShell>
    );
    const view = render(shell(false));
    expect(mounted).toHaveBeenCalledTimes(0);
    view.rerender(shell(true));
    fireEvent.click(screen.getByText("Count 0"));
    view.rerender(shell(false));
    view.rerender(shell(true));
    expect(screen.getByRole("button", { name: "Count 1" })).toBeVisible();
    expect(mounted).toHaveBeenCalledTimes(1);
  });
  it("makes collapsed descendants inert as well as visually hidden", () => {
    const { rerender } = renderShell(false);
    const disclosure = screen.getByRole("button", { name: "Thought" });
    const collapsible = disclosure.parentElement?.nextElementSibling;

    expect(collapsible).toHaveAttribute("inert");
    expect(collapsible).toHaveAttribute("aria-hidden", "true");

    rerender(
      <ThinkingReasoningShell
        active={false}
        expanded
        label="Thought"
        onToggle={vi.fn()}
      >
        <button type="button">Hidden action</button>
      </ThinkingReasoningShell>,
    );

    const expandedCollapsible = disclosure.parentElement?.nextElementSibling;
    expect(expandedCollapsible).not.toHaveAttribute("inert");
    expect(expandedCollapsible).toHaveAttribute("aria-hidden", "false");
  });

  it("auto-follows live overflow smoothly to the bottom, pauses when the user scrolls up, and resumes at the bottom", () => {
    let now = 0;
    let nextId = 1;
    const queued = new Map<number, FrameRequestCallback>();
    const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++;
      queued.set(id, cb);
      return id;
    });
    const cafSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
      queued.delete(id);
    });
    const stepFrames = (count: number) => {
      for (let i = 0; i < count && queued.size > 0; i += 1) {
        now += 16;
        const batch = [...queued.values()];
        queued.clear();
        act(() => {
          for (const cb of batch) cb(now);
        });
      }
    };

    try {
      const renderLive = (count: number, active = true) => (
        <ThinkingReasoningShell active={active} expanded label={active ? "Working" : "Worked"} onToggle={vi.fn()}>
          {Array.from({ length: count }, (_, index) => <div key={index}>Step {index + 1}</div>)}
        </ThinkingReasoningShell>
      );

      const view = render(renderLive(12, true));
      const scrollport = view.container.querySelector(".trajectory-shell-scrollport") as HTMLDivElement;
      expect(scrollport).toBeTruthy();

      let mockScrollHeight = 600;
      Object.defineProperty(scrollport, "clientHeight", { configurable: true, get: () => 300 });
      Object.defineProperty(scrollport, "scrollHeight", { configurable: true, get: () => mockScrollHeight });

      // Trigger live growth -> glides smoothly across frames instead of teleporting in 0 frames.
      mockScrollHeight = 660;
      view.rerender(renderLive(14, true));
      stepFrames(1);
      expect(scrollport.scrollTop).toBeGreaterThan(0);
      expect(scrollport.scrollTop).toBeLessThan(360);
      stepFrames(40);
      expect(scrollport.scrollTop).toBe(360);

      // User manually scrolls up to inspect older steps -> pauses auto-follow.
      scrollport.scrollTop = 40;
      fireEvent.scroll(scrollport);
      mockScrollHeight = 760;
      view.rerender(renderLive(16, true));
      stepFrames(40);
      expect(scrollport.scrollTop).toBe(40);

      // User scrolls back near the bottom -> re-engages auto-follow.
      scrollport.scrollTop = 450;
      fireEvent.scroll(scrollport);
      mockScrollHeight = 840;
      view.rerender(renderLive(18, true));
      stepFrames(40);
      expect(scrollport.scrollTop).toBe(540);

      // Final completion step glides once so the closing row stays visible.
      mockScrollHeight = 880;
      view.rerender(renderLive(19, false));
      stepFrames(40);
      expect(scrollport.scrollTop).toBe(580);
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it("contains vertical overscroll only while expanded with overflow and forwards wheel input on the rail", () => {
    const shell = (expanded: boolean, count: number) => (
      <ThinkingReasoningShell active={false} expanded={expanded} label="Worked" onToggle={vi.fn()}>
        {Array.from({ length: count }, (_, i) => <div key={i}>Step {i + 1}</div>)}
      </ThinkingReasoningShell>
    );
    const view = render(shell(true, 4));
    const scrollport = view.container.querySelector(".trajectory-shell-scrollport") as HTMLDivElement;
    let mockScrollHeight = 120;
    Object.defineProperty(scrollport, "clientHeight", { configurable: true, get: () => 300 });
    Object.defineProperty(scrollport, "scrollHeight", { configurable: true, get: () => mockScrollHeight });

    view.rerender(shell(true, 5));
    expect(scrollport).not.toHaveClass("overscroll-y-contain");

    mockScrollHeight = 720;
    scrollport.scrollTop = 200;
    view.rerender(shell(true, 20));
    expect(scrollport).toHaveClass("overscroll-y-contain");

    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -80 });
    act(() => { screen.getByTestId("trajectory-scroll-rail").dispatchEvent(wheel); });
    expect(wheel.defaultPrevented).toBe(true);
    expect(scrollport.scrollTop).toBe(120);

    view.rerender(shell(false, 20));
    expect(scrollport).not.toHaveClass("overscroll-y-contain");
  });

  it("omits aria-live on the header button and announces verb transitions in a dedicated sr-only live region without 1s timer spam", () => {
    vi.useFakeTimers();
    try {
      let verb = "Thinking";
      const renderClocked = () => (
        <ThinkingReasoningShell
          active
          clockActive
          expanded={false}
          resolveHeader={(nowMs) => ({
            label: verb,
            announcement: verb,
            elapsed: { text: `${Math.max(1, Math.floor((nowMs - startMs) / 1000))}s`, ms: nowMs - startMs },
          })}
          onToggle={vi.fn()}
        >
          <div>Step</div>
        </ThinkingReasoningShell>
      );
      const startMs = Date.now();
      const view = render(renderClocked());
      const button = screen.getByRole("button");
      expect(button).not.toHaveAttribute("aria-live");

      const liveRegion = view.container.querySelector<HTMLElement>('.sr-only[aria-live="polite"]')!;
      expect(liveRegion).toBeInTheDocument();
      expect(liveRegion).toHaveTextContent("");

      // 1s timer ticks must not populate or churn the live announcement region.
      act(() => { vi.advanceTimersByTime(3_000); });
      expect(liveRegion).toHaveTextContent("");

      // Verb transition announces once in the dedicated sr-only region.
      verb = "Running command";
      view.rerender(renderClocked());
      expect(liveRegion).toHaveTextContent("Running command");
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses live auto-follow when the user drags TrajectoryScrollRail", () => {
    let now = 0;
    let nextId = 1;
    const queued = new Map<number, FrameRequestCallback>();
    const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++;
      queued.set(id, cb);
      return id;
    });
    const cafSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
      queued.delete(id);
    });
    const stepFrames = (count: number) => {
      for (let i = 0; i < count && queued.size > 0; i += 1) {
        now += 16;
        const batch = [...queued.values()];
        queued.clear();
        act(() => {
          for (const cb of batch) cb(now);
        });
      }
    };

    try {
      const renderLive = (count: number) => (
        <ThinkingReasoningShell active expanded label="Working" onToggle={vi.fn()}>
          {Array.from({ length: count }, (_, index) => <div key={index}>Step {index + 1}</div>)}
        </ThinkingReasoningShell>
      );
      const view = render(renderLive(12));
      const scrollport = view.container.querySelector(".trajectory-shell-scrollport") as HTMLDivElement;
      let mockScrollHeight = 600;
      Object.defineProperty(scrollport, "clientHeight", { configurable: true, get: () => 200 });
      Object.defineProperty(scrollport, "scrollHeight", { configurable: true, get: () => mockScrollHeight });

      view.rerender(renderLive(14));
      stepFrames(40);
      expect(scrollport.scrollTop).toBe(400);

      // Grabbing the scroll rail lens pauses auto-follow even while still near the bottom.
      const lens = view.container.querySelector<HTMLElement>(".trajectory-scroll-lens")!;
      fireEvent.pointerDown(lens, { button: 0, pointerId: 1, clientY: 180 });
      scrollport.scrollTop = 120;
      fireEvent.scroll(scrollport);
      fireEvent.pointerUp(lens, { button: 0, pointerId: 1, clientY: 60 });

      mockScrollHeight = 820;
      view.rerender(renderLive(18));
      stepFrames(40);
      expect(scrollport.scrollTop).toBe(120);
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });
});
