import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";

import { ModelPresetBadge } from "@/components/thread/ModelPresetBadge";
import type { SessionModelOptions } from "@/lib/types";

function Control({ fast = true, defaultEffort = "medium", efforts = ["low", "medium", "high", "ultra", "persistent"], onChange }: {
  fast?: boolean;
  efforts?: string[];
  defaultEffort?: string | null;
  onChange?: (value: SessionModelOptions) => void;
}) {
  const [value, setValue] = useState<SessionModelOptions>({ reasoning_effort: null, codex_fast_mode: null });
  return <ModelPresetBadge label="Model" modelPreset="Model" isHero modelOptionsControl={{
    data: { value, efforts, effortsPending: false, capability: {
      reasoning_effort: { default: defaultEffort, values: efforts },
      ...(fast ? { codex_fast_mode: { default: true } } : {}),
    } },
    onChange(next) { setValue(next); onChange?.(next); },
  }} />;
}

function select(name: string) {
  fireEvent.click(screen.getByRole("option", { selected: true }));
  fireEvent.click(screen.getByRole("menuitemradio", { name }));
}

it("shows preset values without writing them and saves a reselected value explicitly", () => {
  const onChange = vi.fn();
  render(<Control onChange={onChange} />);
  fireEvent.click(screen.getByRole("button", { name: "Model" }));
  expect(screen.getByRole("option")).toHaveTextContent("Balanced");
  expect(screen.queryByTitle("Balanced")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Fast" })).toHaveAttribute("aria-pressed", "true");
  expect(onChange).not.toHaveBeenCalled();
  select("Low (Light)");
  expect(screen.getByRole("option")).toHaveTextContent("Light");
  const fast = screen.getByRole("button", { name: "Fast" });
  fireEvent.click(fast);
  expect(fast).toHaveAttribute("aria-pressed", "false");
  select("Med (Balanced)");
  expect(onChange).toHaveBeenLastCalledWith({ reasoning_effort: "medium", codex_fast_mode: false });
});

it("lets the model choose the effort when no concrete preset value is known", () => {
  const onChange = vi.fn();
  render(<Control defaultEffort={null} fast={false} onChange={onChange} />);
  fireEvent.click(screen.getByRole("button", { name: "Model" }));
  expect(screen.queryByRole("button", { name: "Fast" })).not.toBeInTheDocument();
  expect(screen.getByRole("option")).toHaveTextContent("Auto");
  select("High (Deep)");
  expect(screen.getByRole("option")).toHaveTextContent("Deep");
  select("Auto");
  expect(onChange).toHaveBeenLastCalledWith({ reasoning_effort: null, codex_fast_mode: null });
});

it("keeps provider modes and custom values alongside the scale, not on it", () => {
  const onChange = vi.fn();
  render(<Control defaultEffort="extended" onChange={onChange} />);
  fireEvent.click(screen.getByRole("button", { name: "Model" }));
  fireEvent.click(screen.getByRole("option"));
  expect(screen.getByRole("menuitemradio", { checked: true })).toHaveTextContent("extended");
  for (const name of ["extended", "Persistent", "Ultra"]) {
    expect(screen.getByRole("menuitemradio", { name })).not.toHaveClass("thinking-level");
  }
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Med (Balanced)" }));
  expect(screen.getByRole("option")).toHaveTextContent("Balanced");
  select("extended");
  expect(onChange).toHaveBeenLastCalledWith({ reasoning_effort: "extended", codex_fast_mode: null });
});

it("keeps a descending Grok catalog in increasing effort order without adding missing levels", () => {
  render(<Control efforts={["xhigh", "high", "low"]} defaultEffort="high" />);
  fireEvent.click(screen.getByRole("button", { name: "Model" }));
  fireEvent.click(screen.getByRole("option"));
  expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["Low", "High", "Extra"]);
});

it("distinguishes a provider's explicit auto value from inheriting the preset", () => {
  const onChange = vi.fn();
  render(<Control efforts={["auto", "low"]} defaultEffort={null} onChange={onChange} />);
  fireEvent.click(screen.getByRole("button", { name: "Model" }));
  expect(screen.getByRole("option")).toHaveTextContent("Default");
  select("Auto");
  expect(onChange).toHaveBeenLastCalledWith({ reasoning_effort: "auto", codex_fast_mode: null });
  select("Default");
  expect(onChange).toHaveBeenLastCalledWith({ reasoning_effort: null, codex_fast_mode: null });
});

it("keeps an out-of-catalog preset selectable without claiming thinking is off", () => {
  render(<Control defaultEffort="none" />);
  fireEvent.click(screen.getByRole("button", { name: "Model" }));
  expect(screen.getByRole("option")).toHaveTextContent("none");
  fireEvent.click(screen.getByRole("option"));
  expect(screen.getByRole("menuitemradio", { checked: true })).toHaveAccessibleName("none");
  expect(screen.queryByText("Answers without extra thinking")).not.toBeInTheDocument();
});

it("keeps the popover open with a loading ring while efforts are pending and exposes retry UI on catalog failure", () => {
  const onRetryEfforts = vi.fn();
  const baseValue: SessionModelOptions = { reasoning_effort: null, codex_fast_mode: null };
  const { rerender } = render(
    <ModelPresetBadge
      label="Model"
      modelPreset="Model"
      isHero
      modelOptionsControl={{
        data: {
          value: baseValue,
          efforts: [],
          effortsPending: true,
          capability: { reasoning_effort: { default: "high", values: [] } },
        },
        onChange: vi.fn(),
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Model" }));
  const option = screen.getByRole("option", { selected: true });
  expect(option).toHaveAttribute("aria-busy", "true");
  expect(option.querySelector(".thinking-summary")).toHaveAttribute("data-pending", "true");
  expect(option.querySelector("svg")).not.toBeNull();
  fireEvent.click(option);
  expect(screen.getByRole("dialog")).toBeInTheDocument();

  rerender(
    <ModelPresetBadge
      label="Model"
      modelPreset="Model"
      isHero
      modelOptionsControl={{
        data: {
          value: baseValue,
          efforts: [],
          effortsPending: false,
          effortsFailed: true,
          onRetryEfforts,
          capability: { reasoning_effort: { default: "high", values: [] } },
        },
        onChange: vi.fn(),
      }}
    />,
  );
  expect(screen.getByRole("option", { selected: true }).querySelector(".thinking-summary")).toHaveAttribute("data-failed", "true");
  expect(screen.getByRole("alert")).toHaveTextContent("Refresh failed. Click to retry");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(onRetryEfforts).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});
