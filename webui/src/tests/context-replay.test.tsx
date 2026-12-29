import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ContextInspector } from "@/components/thread/ContextInspector";
import type { ContextGraph, ContextSnapshot } from "@/lib/types";

vi.mock("@/components/thread/ContextGraphScene", () => ({
  ContextGraphScene: ({ graph, onReady }: { graph: ContextGraph; onReady: (graph: ContextGraph) => void }) =>
    <button onClick={() => onReady(graph)}>Paint snapshot</button>,
}));
afterEach(() => vi.useRealTimers());

async function start(count: number) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const snapshots: ContextSnapshot[] = Array.from({ length: count }, (_, index) => ({
    id: String(index), contextWindowTokens: 10000,
    usage: { prompt_tokens: (index + 1) * 100 }, graph: { nodes: [], edges: [] },
  }));
  await act(async () => {
    render(<ContextInspector context={null} rounds={[]} snapshots={snapshots} />);
    await vi.dynamicImportSettled();
  });
  const play = screen.getByRole("button", { name: "Play context history" });
  fireEvent.click(play);
  return play;
}
const paint = () => fireEvent.click(screen.getByRole("button", { name: "Paint snapshot" }));
const progress = () => screen.getByRole("progressbar").getAttribute("aria-valuenow");

it("replays short histories at five steps per second, supports pause/resume/stepping, and can restart", async () => {
  const play = await start(2);
  const pause = screen.getByRole("button", { name: "Pause context history" });
  expect(pause).toBeEnabled();
  expect(progress()).toBe("1");
  expect(screen.getByTestId("context-inline-tokens")).toHaveTextContent("100 / 10,000 tokens");
  fireEvent.click(pause);
  const resume = screen.getByRole("button", { name: "Resume context history" });
  expect(resume).toBeEnabled();
  paint();
  act(() => vi.advanceTimersByTime(400));
  expect(progress()).toBe("1");

  const nextStep = screen.getByRole("button", { name: "Next step" });
  const prevStep = screen.getByRole("button", { name: "Previous step" });
  const slider = screen.getByRole("slider", { name: "Replay progress" });
  expect(prevStep).toBeDisabled();
  expect(nextStep).toBeEnabled();
  fireEvent.click(nextStep);
  expect(progress()).toBe("2");
  expect(slider).toHaveValue("2");
  fireEvent.change(slider, { target: { value: "1" } });
  expect(progress()).toBe("1");

  fireEvent.click(resume);
  expect(screen.getByRole("button", { name: "Pause context history" })).toBeEnabled();
  paint();
  act(() => vi.advanceTimersByTime(200));
  expect(progress()).toBe("2");
  paint();
  act(() => vi.advanceTimersByTime(200));
  expect(screen.getByRole("button", { name: "Play context history" })).toBeEnabled();
  fireEvent.click(play);
  expect(progress()).toBe("1");
  fireEvent.click(screen.getByRole("button", { name: "Exit replay" }));
  expect(screen.queryByRole("slider", { name: "Replay progress" })).not.toBeInTheDocument();
  expect(progress()).toBe("2");
});

it("speeds up longer histories without dropping unpainted snapshots", async () => {
  await start(400);
  act(() => vi.advanceTimersByTime(350));
  expect(progress()).toBe("1");
  paint();
  act(() => vi.advanceTimersByTime(1));
  expect(progress()).toBe("2");
  paint();
  act(() => vi.advanceTimersByTime(1));
  expect(progress()).toBe("3");
  paint();
  act(() => vi.advanceTimersByTime(1));
  expect(progress()).toBe("4");
  paint();
  act(() => vi.advanceTimersByTime(47));
  expect(progress()).toBe("5");
});

it("keeps replay usage frame-local and restores the latest measurement when playback ends", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const snapshots: ContextSnapshot[] = [
    { id: "measured", contextWindowTokens: 10000, usage: { prompt_tokens: 1000, cached_tokens: 500 }, graph: { nodes: [], edges: [] } },
    { id: "pending", contextWindowTokens: 20000, graph: { nodes: [], edges: [] } },
  ];
  await act(async () => {
    render(<ContextInspector context={{ contextTokens: 1000, contextWindowTokens: 10000 }}
      rounds={[{ inputTokens: 1000, cachedTokens: 500 }]} snapshots={snapshots} />);
    await vi.dynamicImportSettled();
  });
  expect(progress()).toBe("10");
  expect(screen.getByTestId("context-inline-tokens")).toHaveTextContent("1,000 / 10,000 tokens");
  const play = screen.getByRole("button", { name: "Play context history" });
  fireEvent.click(play);
  expect(progress()).toBe("10");
  paint();
  act(() => vi.advanceTimersByTime(200));
  expect(progress()).toBeNull();
  expect(screen.getByTestId("context-inline-tokens")).toHaveTextContent("- / 20,000 tokens");
  fireEvent.pointerEnter(screen.getByRole("progressbar").parentElement!.parentElement!);
  expect(screen.getByText("- / 20k")).toBeVisible();
  expect(screen.queryByText("50%")).not.toBeInTheDocument();
  paint();
  act(() => vi.advanceTimersByTime(200));
  expect(screen.getByRole("button", { name: "Play context history" })).toBeEnabled();
  expect(progress()).toBe("10");
  expect(screen.getByTestId("context-inline-tokens")).toHaveTextContent("1,000 / 10,000 tokens");
  expect(screen.getByText("1k / 10k")).toBeVisible();
  expect(screen.getByText("50%")).toBeVisible();
});
