import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAllLocaleResources, setAppLanguage } from "@/i18n";
import { TokenUsageCard } from "@/components/settings/TokenUsageCard";
import { TokenUsageDailyComposition } from "@/components/settings/TokenUsageDailyComposition";
import { TokenUsageModelTrend } from "@/components/settings/TokenUsageModelTrend";
import { TokenUsageStudio } from "@/components/settings/TokenUsageStudio";
import { buildDailyWindow } from "@/components/settings/usage-activity";
import type { SettingsPayload } from "@/lib/types";

type Usage = NonNullable<SettingsPayload["usage"]>;
function day(date: string, tokens: number): Usage["days"][number] {
  return {
    date,
    total_tokens: tokens,
    input_tokens: tokens,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cache_read_observed_input_tokens: 0,
    cache_write_observed_input_tokens: 0,
    requests: 1,
  };
}
function usage(days: Usage["days"], extra: Partial<Usage> = {}): Usage {
  return {
    days,
    total_tokens: 999999,
    total_tokens_30d: 999999,
    total_tokens_365d: 1_500_000,
    peak_day_tokens: 999999,
    current_streak_days: 0,
    longest_streak_days: 0,
    active_days_30d: 0,
    requests_30d: 0,
    updated_at: "2026-09-09T00:00:00Z",
    ...extra,
  };
}

describe("Token usage card", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-09T12:00:00Z"));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("renders activity heatmap, mode switching (Daily/Weekly), daily avg/cache/peak strip, and source breakdown", () => {
    const today = {
      ...day("2026-09-09", 300),
      input_tokens: 240,
      output_tokens: 60,
      cache_read_tokens: 120,
      cache_read_observed_input_tokens: 180,
      cache_miss_tokens: 60,
      cache_unknown_tokens: 60,
      estimated_tokens: 100,
      sources: { user: day("2026-09-09", 200) },
    };
    render(
      <TokenUsageCard
        timeZone="UTC"
        usage={usage(
          [day("2026-08-10", 9000), day("2026-08-11", 100), today, day("2026-09-10", 9000)],
          { peak_day_tokens: 9000 },
        )}
      />,
    );

    expect(screen.getByLabelText("400 tokens in the last 30 days")).toBeInTheDocument();
    const heatmapGroup = screen.getByRole("group", { name: "Daily tokens" });
    const cells = within(heatmapGroup).getAllByRole("img");
    const tabStops = cells.filter((cell) => cell.tabIndex === 0);
    expect(tabStops).toHaveLength(1);
    const activeCells = cells.filter((cell) => cell.dataset.interactive === "true");
    expect(activeCells).toHaveLength(3);
    expect(tabStops[0]).toBe(activeCells[2]);
    expect(activeCells[0]).toHaveAccessibleName(/2026-08-10: 9,000 tokens, 1 requests/);
    expect(activeCells[1]).toHaveAccessibleName(/2026-08-11: 100 tokens, 1 requests/);
    expect(activeCells[2]).toHaveAccessibleName(/Cached input: 120, Cache write: 0, Cache miss: 60, Unknown status: 60, Output: 60/);
    expect(screen.getByText("13.3")).toBeInTheDocument();
    expect(screen.getByText("66.7%")).toBeInTheDocument();
    expect(screen.getAllByText("50%")).toHaveLength(2);
    expect(screen.getByText("Unclassified")).toBeInTheDocument();

    activeCells[2].focus();
    fireEvent.keyDown(activeCells[2], { key: "Home" });
    expect(activeCells[0]).toHaveFocus();
    expect(activeCells[0].tabIndex).toBe(0);
    expect(activeCells[2].tabIndex).toBe(-1);
    fireEvent.keyDown(activeCells[0], { key: "ArrowDown" });
    expect(activeCells[1]).toHaveFocus();
    fireEvent.keyDown(activeCells[1], { key: "ArrowRight" });
    expect(activeCells[2]).toHaveFocus();
    fireEvent.keyDown(activeCells[2], { key: "ArrowLeft" });
    expect(activeCells[1]).toHaveFocus();
    fireEvent.keyDown(activeCells[1], { key: "End" });
    expect(activeCells[2]).toHaveFocus();

    const tabs = screen.getByRole("tablist", { name: "Token activity view" });
    expect(within(tabs).getAllByRole("tab")).toHaveLength(2);
    const weeklyTab = within(tabs).getByRole("tab", { name: "Weekly" });
    fireEvent.click(weeklyTab);
    expect(weeklyTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("group", { name: "Weekly token activity" })).toBeInTheDocument();

    fireEvent.keyDown(weeklyTab, { key: "ArrowRight" });
    expect(within(tabs).getByRole("tab", { name: "Daily" })).toHaveAttribute("aria-selected", "true");
  });

  it("scrolls the daily heatmap viewport toward the latest week in RTL direction", () => {
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(600);
    const getComputedStyleSpy = vi.spyOn(window, "getComputedStyle").mockReturnValue({ direction: "rtl" } as CSSStyleDeclaration);
    try {
      const { container } = render(
        <TokenUsageCard timeZone="UTC" usage={usage([day("2026-09-09", 300)])} />,
      );
      const viewport = container.querySelector<HTMLDivElement>(".token-heatmap-viewport");
      expect(viewport?.scrollLeft).toBe(-600);
    } finally {
      scrollWidthSpy.mockRestore();
      getComputedStyleSpy.mockRestore();
    }
  });

  it("renders 30-day cache partitions, read-only legacy breakdown, and dynamic legend entries in daily composition", () => {
    const today = {
      ...day("2026-09-09", 300),
      input_tokens: 240,
      output_tokens: 60,
      cache_read_tokens: 120,
      cache_read_observed_input_tokens: 180,
      cache_miss_tokens: 60,
      cache_unknown_tokens: 60,
      estimated_tokens: 100,
    };
    const days30 = buildDailyWindow(usage([day("2026-08-11", 100), today]), "2026-09-09", 30);
    render(<TokenUsageDailyComposition days={days30} />);
    const bars = within(screen.getByRole("group", { name: "Daily tokens" })).getAllByRole("img");
    expect(bars).toHaveLength(30);
    expect(bars.filter((bar) => bar.tabIndex === 0)).toEqual([bars[0], bars[29]]);
    expect(bars[0]).toHaveAccessibleName(/2026-08-11: 100 tokens, 1 requests/);
    expect(bars[29]).toHaveAccessibleName(/Cached input: 120, Cache write: 0, Cache miss: 60, Unknown status: 60, Output: 60/);
    const segments = bars[29].firstElementChild?.children;
    expect(segments).toHaveLength(4);
    expect(segments?.[0]).toHaveStyle({ height: "40%" });
    expect(segments?.[1]).toHaveStyle({ height: "20%" });
    expect(segments?.[2]).toHaveStyle({ height: "20%" });
    expect(segments?.[3]).toHaveStyle({ height: "20%" });
    expect(bars[0]).toHaveAccessibleName(/Cache miss: 0, Unknown status: 100/);
    expect(screen.getByText("13.3")).toBeInTheDocument();
    expect(screen.getByText(/Sep 9/)).toBeInTheDocument();

    for (const read of [0, 100]) {
      cleanup();
      const output = read === 0 ? 20 : 40;
      const total = read + 100 + output;
      const partitionToday = {
        ...day("2026-09-09", total),
        input_tokens: read + 100,
        output_tokens: output,
        cache_read_tokens: read,
        cache_write_tokens: 100,
        cache_read_observed_input_tokens: read,
        cache_write_observed_input_tokens: read + 100,
        cache_miss_tokens: 0,
        cache_unknown_tokens: 0,
      };
      render(<TokenUsageDailyComposition days={buildDailyWindow(usage([partitionToday]), "2026-09-09", 30)} />);
      const bar = within(screen.getByRole("group", { name: "Daily tokens" })).getAllByRole("img")[29];
      expect(bar, `cached input=${read}`).toHaveAccessibleName(
        new RegExp(`Cached input: ${read}, Cache write: 100, Cache miss: 0, Unknown status: 0, Output: ${output}`),
      );
      const barSegments = Array.from(bar.firstElementChild!.children);
      const values = [read, 100, output].filter((value) => value > 0);
      expect(barSegments, `cached input=${read}`).toHaveLength(values.length);
      barSegments.forEach((segment, index) =>
        expect(segment, `cached input=${read} seg=${index}`).toHaveStyle({ height: `${(values[index] / total) * 100}%` }),
      );
    }

    cleanup();
    const legacy = {
      ...day("2026-09-09", 240),
      input_tokens: 200,
      output_tokens: 40,
      cache_read_tokens: 100,
      cache_write_tokens: 100,
      cache_read_observed_input_tokens: 100,
      cache_write_observed_input_tokens: 200,
    };
    render(<TokenUsageDailyComposition days={buildDailyWindow(usage([legacy]), "2026-09-09", 30)} />);
    const legacyBar = within(screen.getByRole("group", { name: "Daily tokens" })).getAllByRole("img")[29];
    expect(legacyBar).toHaveAccessibleName(/Cached input: 100, Cache write: 0, Cache miss: 0, Unknown status: 100, Output: 40/);
    expect(legacyBar.firstElementChild?.children).toHaveLength(3);
    expect(legacyBar.firstElementChild?.children[1]).toHaveStyle({ height: `${(100 / 240) * 100}%` });

    cleanup();
    const legendToday = { ...day("2026-09-09", 1000), cache_read_tokens: 200, cache_read_observed_input_tokens: 400 };
    const { rerender } = render(<TokenUsageDailyComposition days={buildDailyWindow(usage([legendToday]), "2026-09-09", 30)} />);
    expect(screen.getByText("Cached input")).toBeInTheDocument();
    expect(screen.queryByText("Cache write")).not.toBeInTheDocument();
    rerender(
      <TokenUsageDailyComposition
        days={buildDailyWindow(
          usage([{ ...legendToday, cache_write_tokens: 150, cache_write_observed_input_tokens: 400, cache_miss_tokens: 50, cache_unknown_tokens: 600 }]),
          "2026-09-09",
          30,
        )}
      />,
    );
    expect(screen.getByText("Cache write")).toBeInTheDocument();
  });

  it("renders empty, unavailable, and locally estimated token usage states and opens the studio dialog", () => {
    render(<TokenUsageCard usage={usage([])} />);
    expect(screen.getByRole("status")).toHaveTextContent("No token usage in the last 30 days.");

    cleanup();
    render(<TokenUsageCard usage={usage([{ ...day("2026-09-09", 1000), estimated_tokens: 250 }])} />);
    fireEvent.click(screen.getByRole("button", { name: "View details" }));
    const details = screen.getByRole("dialog", { name: "Token usage" });
    expect(within(details).getByText("25% of tokens are estimated")).toBeInTheDocument();

    cleanup();
    render(<TokenUsageCard />);
    expect(screen.getByRole("status")).toHaveTextContent("Usage data is unavailable.");
    expect(screen.getByText("-")).toBeInTheDocument();

    cleanup();
    const { container: loadingCardContainer } = render(<TokenUsageCard loading />);
    expect(screen.getByRole("status", { name: "Loading token usage" })).toHaveAttribute("aria-busy", "true");
    expect(loadingCardContainer.querySelector('[data-usage-card-skeleton="loading"]')).toBeInTheDocument();
    expect(screen.queryByText("Usage data is unavailable.")).not.toBeInTheDocument();
  });

  it("renders studio loading skeletons, model breakdown skeletons, and static placeholder with retry toast on failure", () => {
    const { container, rerender } = render(
      <TokenUsageStudio loading activityCard={<TokenUsageCard variant="studio" />} />,
    );
    expect(screen.getByRole("status", { name: "Loading token usage" })).toHaveAttribute("aria-busy", "true");
    expect(container.querySelector('[data-usage-studio-skeleton="loading"]')).toBeInTheDocument();
    expect(screen.queryByText("Usage data is unavailable.")).not.toBeInTheDocument();

    const onRetry = vi.fn();
    rerender(
      <TokenUsageStudio loading={false} onRetry={onRetry} activityCard={<TokenUsageCard variant="studio" />} />,
    );
    expect(container.querySelector('[data-usage-studio-skeleton="static"]')).toBeInTheDocument();
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Usage data is unavailable.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(<TokenUsageStudio usage={usage([])} loading />);
    expect(container.querySelector('[data-usage-models-skeleton="loading"]')).toBeInTheDocument();
  });

  it("renders 3-card KPI strip, switchable 30-day breakdown, and model leaderboard in TokenUsageStudio", () => {
    const studioUsage = usage(
      [
        {
          ...day("2026-09-09", 2000),
          input_tokens: 1600,
          output_tokens: 400,
          cache_read_tokens: 1200,
          cache_read_observed_input_tokens: 1600,
          sources: { user: day("2026-09-09", 1800), dream: day("2026-09-09", 200) },
        },
      ],
      {
        total_tokens_30d: 2000,
        total_tokens_365d: 8000,
        requests_30d: 20,
        failed_requests_30d: 1,
        cache_read_tokens_30d: 1200,
        cache_read_observed_input_tokens_30d: 1600,
        cache_read_rate_30d: 0.75,
        providers_30d: [
          {
            ...day("2026-09-09", 1500),
            provider: "openai",
            model: "gpt-5.4",
            cache_read_tokens: 900,
            cache_read_observed_input_tokens: 1200,
            reported_tokens: 1500,
            estimated_tokens: 0,
            requests: 15,
            successful_requests: 15,
            failed_requests: 0,
            reported_requests: 15,
            estimated_requests: 0,
            measured_output_tokens: 600,
            generation_ms: 10_000,
            ttft_ms: 15_000,
            timed_requests: 10,
            duration_ms: 25_000,
          },
        ],
        model_days_30d: [
          {
            date: "2026-09-09",
            provider: "openai",
            model: "gpt-5.4",
            total_tokens: 1500,
            measured_output_tokens: 600,
            generation_ms: 10_000,
            ttft_ms: 15_000,
            timed_requests: 10,
            cache_read_tokens: 900,
            cache_read_observed_input_tokens: 1200,
          },
        ],
      },
    );

    render(<TokenUsageStudio usage={studioUsage} timeZone="UTC" />);
    expect(screen.getByText("30-day volume")).toBeInTheDocument();
    expect(screen.getByText("Cache hit rate")).toBeInTheDocument();
    expect(screen.getByText("Requests")).toBeInTheDocument();

    expect(screen.getByRole("group", { name: "Model trends" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Daily tokens" })).not.toBeInTheDocument();

    const breakdownTabs = screen.getByRole("tablist", { name: "30-day breakdown view" });
    const cacheTab = within(breakdownTabs).getByRole("tab", { name: "Cache & output" });
    fireEvent.click(cacheTab);
    expect(cacheTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("group", { name: "Daily tokens" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Model trends" })).not.toBeInTheDocument();

    fireEvent.keyDown(cacheTab, { key: "ArrowLeft" });
    expect(within(breakdownTabs).getByRole("tab", { name: "By model" })).toHaveAttribute("aria-selected", "true");

    const modelList = screen.getByRole("list", { name: "Favorite models" });
    expect(within(modelList).getByText("gpt-5.4")).toBeInTheDocument();
    expect(within(modelList).getByText("Most used")).toBeInTheDocument();
    expect(within(modelList).getByText("60 tok/s")).toBeInTheDocument();
    expect(within(modelList).getByText("TTFT 1.5s")).toBeInTheDocument();
  });

  it("renders model trend plot layout and merges provider-prefixed and bare model ids", () => {
    const plotDays = Array.from({ length: 30 }, (_, index) => {
      const date = `2026-09-${String(index + 1).padStart(2, "0")}`;
      return { date, usage: day(date, index === 0 ? 30_000_000 : index === 1 ? 1 : 0) };
    });
    const { container } = render(
      <TokenUsageModelTrend
        days={plotDays}
        modelDays={[
          { date: plotDays[0].date, provider: "openai", model: "a", total_tokens: 20_000_000 },
          { date: plotDays[0].date, provider: "xai", model: "b", total_tokens: 10_000_000 },
          { date: plotDays[1].date, provider: "openai", model: "a", total_tokens: 1 },
        ]}
      />,
    );
    const plot = container.querySelector("[data-model-usage-plot]")!;
    const bars = within(screen.getByRole("group", { name: "Model trends" })).getAllByRole("img");
    expect(plot).toContainElement(bars[0]);
    const baseline = container.querySelector<HTMLElement>('[data-model-usage-gridline="2"]')!;
    expect(plot).toContainElement(baseline);
    expect(baseline.parentElement).toHaveStyle({ top: "100%" });
    expect(plot).not.toContainElement(screen.getByText("Sep 1"));
    expect(bars[0].firstElementChild).toHaveStyle({ height: "100%" });
    expect(bars[0].firstElementChild?.children).toHaveLength(2);
    expect(bars[1].firstElementChild).toHaveStyle({ height: `${(1 / 30_000_000) * 100}%` });
    expect(bars[2].children).toHaveLength(0);

    cleanup();
    const days = Array.from({ length: 30 }, (_, index) => {
      const date = new Date("2026-09-09T00:00:00Z");
      date.setUTCDate(date.getUTCDate() - 29 + index);
      const key = date.toISOString().slice(0, 10);
      return { date: key, usage: day(key, index === 29 ? 1000 : 0) };
    });
    render(
      <TokenUsageModelTrend
        days={days}
        models={[
          {
            ...day("2026-09-09", 600),
            provider: "openai_codex",
            model: "openai-codex/gpt-6",
            cache_read_tokens: 100,
            cache_read_observed_input_tokens: 200,
            reported_tokens: 600,
            estimated_tokens: 0,
            successful_requests: 1,
            failed_requests: 0,
            reported_requests: 1,
            estimated_requests: 0,
            generation_ms: 0,
            measured_output_tokens: 0,
            ttft_ms: 0,
            timed_requests: 0,
            duration_ms: 0,
          },
          {
            ...day("2026-09-09", 400),
            provider: "openai_codex",
            model: "gpt-6",
            cache_read_tokens: 50,
            cache_read_observed_input_tokens: 100,
            reported_tokens: 400,
            estimated_tokens: 0,
            successful_requests: 1,
            failed_requests: 0,
            reported_requests: 1,
            estimated_requests: 0,
            generation_ms: 0,
            measured_output_tokens: 0,
            ttft_ms: 0,
            timed_requests: 0,
            duration_ms: 0,
          },
        ]}
        modelDays={[
          { date: "2026-09-09", provider: "openai_codex", model: "openai-codex/gpt-6", total_tokens: 600 },
          { date: "2026-09-09", provider: "openai_codex", model: "gpt-6", total_tokens: 400 },
        ]}
      />,
    );
    expect(screen.getAllByText("gpt-6")).toHaveLength(1);
    expect(screen.getByLabelText("gpt-6: Total tokens: 1,000 (100%), Cache hit rate: 50%")).toBeInTheDocument();
  });

  it("reports per-model metrics and keeps the five leading series with an Other models remainder", () => {
    const metricsDays = Array.from({ length: 30 }, (_, index) => {
      const date = new Date("2026-09-09T00:00:00Z");
      date.setUTCDate(date.getUTCDate() - 29 + index);
      const key = date.toISOString().slice(0, 10);
      return { date: key, usage: day(key, index === 29 ? 1500 : 0) };
    });
    render(
      <TokenUsageModelTrend
        days={metricsDays}
        modelDays={[
          {
            date: "2026-09-09",
            provider: "openai",
            model: "fast",
            total_tokens: 1000,
            measured_output_tokens: 400,
            generation_ms: 8000,
            ttft_ms: 3200,
            timed_requests: 1,
            cache_read_tokens: 700,
            cache_read_observed_input_tokens: 1000,
          },
          { date: "2026-09-09", provider: "openai", model: "legacy", total_tokens: 500 },
        ]}
      />,
    );
    const metricsColumn = screen.getAllByRole("img")[29];
    const label = metricsColumn.getAttribute("aria-label") ?? "";
    expect(label).toContain("fast: 1,000, 50 tok/s, 3.2s to first token, 70% cache hit");
    expect(label).toContain("legacy: 500, Other models");

    cleanup();
    const cappedDays = Array.from({ length: 30 }, (_, index) => {
      const date = new Date("2026-09-09T00:00:00Z");
      date.setUTCDate(date.getUTCDate() - 29 + index);
      const key = date.toISOString().slice(0, 10);
      return { date: key, usage: day(key, index === 29 ? 2200 : 0) };
    });
    render(
      <TokenUsageModelTrend
        days={cappedDays}
        models={[
          {
            ...day("2026-09-09", 600),
            provider: "provider",
            model: "model-5",
            cache_read_tokens: 120,
            cache_read_observed_input_tokens: 150,
            reported_tokens: 600,
            estimated_tokens: 0,
            successful_requests: 1,
            failed_requests: 0,
            reported_requests: 1,
            estimated_requests: 0,
            generation_ms: 0,
            measured_output_tokens: 0,
            ttft_ms: 0,
            timed_requests: 0,
            duration_ms: 0,
          },
        ]}
        modelDays={Array.from({ length: 6 }, (_, index) => ({
          date: "2026-09-09",
          provider: "provider",
          model: `model-${index}`,
          total_tokens: (index + 1) * 100,
        }))}
      />,
    );
    const column = screen.getAllByRole("img")[29];
    expect(screen.getAllByRole("img").filter((bar) => bar.tabIndex === 0)).toEqual([column]);
    expect(column).toHaveAccessibleName(/2026-09-09: 2,200 tokens/);
    expect(column).toHaveAccessibleName(/model-5: 600/);
    expect(column).toHaveAccessibleName(/Other models: 200/);
    const legend = screen.getByLabelText("model-5: Total tokens: 600 (27.3%), Cache hit rate: 80%");
    expect(legend).toHaveAttribute("tabindex", "0");
    expect(legend.tagName).toBe("BUTTON");
    expect(legend).toHaveAttribute("aria-pressed", "false");
    expect(legend).toHaveTextContent("27.3%");
    fireEvent.click(legend);
    expect(legend).toHaveAttribute("aria-pressed", "true");
    fireEvent.pointerLeave(legend);
    expect(legend).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(legend);
    expect(legend).toHaveAttribute("aria-pressed", "false");
  });

  it("labels chart time windows truthfully, preserves 30-day aria-label on hover, renders weekday labels, and toggles scroll fade at scrollLeft=0", () => {
    const clientWidthSpy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(320);
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(560);
    try {
      const { container } = render(
        <TokenUsageCard
          timeZone="UTC"
          usage={usage([day("2026-08-10", 9000), day("2026-09-09", 400)], { peak_day_tokens: 9000 })}
        />,
      );
      expect(screen.getByText("Last 30 days")).toBeInTheDocument();
      expect(screen.getByText("Last 32 weeks")).toBeInTheDocument();
      expect(screen.getByLabelText("400 tokens in the last 30 days")).toHaveTextContent("400");

      const weekdays = screen.getByTestId("token-heatmap-weekdays");
      expect(weekdays).toHaveTextContent(/Mon/);
      expect(weekdays).toHaveTextContent(/Wed/);
      expect(weekdays).toHaveTextContent(/Fri/);

      const viewport = container.querySelector<HTMLDivElement>(".token-heatmap-viewport")!;
      expect(viewport.dataset.fadeLeft).toBe("true");
      viewport.scrollLeft = 0;
      fireEvent.scroll(viewport);
      expect(viewport.dataset.fadeLeft).toBeUndefined();
      expect(viewport.dataset.fadeRight).toBe("true");

      const heatmapGroup = screen.getByRole("group", { name: "Daily tokens" });
      const activeCells = within(heatmapGroup).getAllByRole("img").filter((cell) => cell.dataset.interactive === "true");
      fireEvent.pointerEnter(activeCells[0]);
      expect(screen.getByLabelText("400 tokens in the last 30 days")).toHaveTextContent("400");
      expect(screen.getByTestId("token-usage-stage-readout")).toHaveTextContent("9K tokens");

      const tabs = screen.getByRole("tablist", { name: "Token activity view" });
      fireEvent.click(within(tabs).getByRole("tab", { name: "Weekly" }));
      expect(screen.getByText("Last 20 weeks")).toBeInTheDocument();
    } finally {
      clientWidthSpy.mockRestore();
      scrollWidthSpy.mockRestore();
    }
  });

  it("matches distinct composition fills to the legend and labels the tokens axis and average", () => {
    const today = {
      ...day("2026-09-09", 400),
      input_tokens: 310,
      output_tokens: 80,
      cache_read_tokens: 100,
      cache_write_tokens: 100,
      cache_read_observed_input_tokens: 300,
      cache_write_observed_input_tokens: 300,
      cache_miss_tokens: 100,
      cache_unknown_tokens: 10,
    };
    const small = {
      ...day("2026-09-08", 4), input_tokens: 3, output_tokens: 1,
      cache_read_tokens: 1, cache_write_tokens: 1, cache_miss_tokens: 1, cache_unknown_tokens: 0,
    };
    const { container } = render(
      <TokenUsageDailyComposition days={buildDailyWindow(usage([small, today]), "2026-09-09", 30)} />,
    );
    expect(screen.getByText("tokens")).toBeInTheDocument();
    // Keep the label with its Y-axis value, outside the final (peak) bar.
    expect.soft(screen.getByText("Avg").parentElement).toBe(screen.getByText("13.5"));
    const bars = within(screen.getByRole("group", { name: "Daily tokens" })).getAllByRole("img");
    const segments = Array.from(bars[29].firstElementChild!.children);
    const fill = (node: Element) => Array.from(node.classList).find((name) => name.startsWith("bg-"));
    const colors = segments.map(fill);
    expect(colors).toHaveLength(6);
    expect(colors).not.toContain(undefined);
    expect(new Set(colors).size).toBe(6);
    expect(screen.getAllByRole("button").map((button) => fill(button.firstElementChild!))).toEqual(colors);
    expect(bars[29].firstElementChild?.className).toContain("gap-[1px]");
    // Three 1px gaps would consume the entire 2px bar.
    expect(bars[28].firstElementChild?.className).not.toContain("gap-[1px]");
    expect(container.querySelectorAll('[data-usage-gridline]')).toHaveLength(3);
  });

  it("aligns trailing month labels inside the heatmap, makes daily composition legend keyboard-focusable, and localizes telemetry units in zh-CN", async () => {
    const { container } = render(
      <TokenUsageCard timeZone="UTC" usage={usage([day("2026-09-09", 300)])} />,
    );
    const monthLabels = Array.from(container.querySelectorAll<HTMLSpanElement>(".token-heatmap-viewport span.whitespace-nowrap"));
    expect(monthLabels.length).toBeGreaterThan(0);
    expect(monthLabels[monthLabels.length - 1].getAttribute("style")).toMatch(/inset-inline-end:\s*0(?:px)?/);

    cleanup();
    const legendToday = { ...day("2026-09-09", 1000), cache_read_tokens: 200, cache_read_observed_input_tokens: 400 };
    render(<TokenUsageDailyComposition days={buildDailyWindow(usage([legendToday]), "2026-09-09", 30)} />);
    const legendBtn = screen.getByRole("button", { name: /^Cached input/ });
    expect(legendBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(legendBtn);
    expect(legendBtn).toHaveAttribute("aria-pressed", "true");

    cleanup();
    await loadAllLocaleResources();
    await setAppLanguage("zh-CN");
    try {
      const studioUsage = usage(
        [day("2026-09-09", 2000)],
        {
          total_tokens_30d: 2000,
          providers_30d: [
            {
              ...day("2026-09-09", 1500),
              provider: "openai",
              model: "gpt-5.4",
              cache_read_tokens: 900,
              cache_read_observed_input_tokens: 1200,
              reported_tokens: 1500,
              estimated_tokens: 0,
              requests: 15,
              successful_requests: 15,
              failed_requests: 0,
              reported_requests: 15,
              estimated_requests: 0,
              measured_output_tokens: 600,
              generation_ms: 10_000,
              ttft_ms: 15_000,
              timed_requests: 10,
              duration_ms: 25_000,
            },
          ],
          model_days_30d: [
            {
              date: "2026-09-09",
              provider: "openai",
              model: "gpt-5.4",
              total_tokens: 1500,
              measured_output_tokens: 600,
              generation_ms: 10_000,
              ttft_ms: 15_000,
              timed_requests: 10,
              cache_read_tokens: 900,
              cache_read_observed_input_tokens: 1200,
            },
          ],
        },
      );
      render(<TokenUsageStudio usage={studioUsage} timeZone="UTC" />);
      expect(screen.getByText("60 Token/秒")).toBeInTheDocument();
      expect(screen.getByText("首字延迟 1.5秒")).toBeInTheDocument();
    } finally {
      cleanup();
      await act(async () => {
        await setAppLanguage("en");
      });
    }
  });
});
