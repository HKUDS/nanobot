import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import { fmtDateTime } from "@/lib/format-time";
import { focusWithTab } from "./focus-with-tab";

vi.mock("@/components/MarkdownText", () => ({ MarkdownText: ({ children }: { children: string }) => <p>{children}</p> }));
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("desktop hover timestamp", () => {
  it("shows user creation / assistant completion time without opening a panel on click", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 8, 24, 16));
    const createdAt = new Date(2026, 8, 23, 12).getTime();
    const completedAt = new Date(2026, 8, 24, 14, 32).getTime();
    const { container } = render(<ThreadMessages messages={[
      { id: "u", role: "user", content: "Question", createdAt },
      { id: "a", role: "assistant", content: "Answer", createdAt, completedAt },
    ]} />);
    const times = container.querySelectorAll<HTMLTimeElement>("[data-message-side-actions] time[data-message-hover-time]");
    expect(times).toHaveLength(2);
    expect(times[0]).toHaveTextContent("9/23");
    expect(times[1]).toHaveTextContent("14:32");
    expect(times[1]).toHaveAttribute("datetime", new Date(completedAt).toISOString());
    fireEvent.click(times[1]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(times[1]).toHaveAttribute("tabindex", "0");
    focusWithTab(times[1]);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(fmtDateTime(completedAt));
  });

  it("refreshes the short date when hovering again after midnight", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const createdAt = new Date(2026, 11, 31, 23, 30).getTime();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 50));
    const { container } = render(<ThreadMessages messages={[{ id: "a", role: "assistant", content: "Answer", createdAt }]} />);
    const time = container.querySelector("[data-message-hover-time]")!;
    const row = time.closest("[data-thread-display-unit]")!;
    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    expect(time).toHaveTextContent("23:30");
    fireEvent.pointerLeave(row, { pointerType: "mouse", relatedTarget: document.body });
    vi.setSystemTime(new Date(2027, 0, 1, 0, 10));
    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    expect(time).toHaveTextContent("12/31");
  });

  it("falls back to creation time and omits invalid timestamps", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 8, 24, 16));
    const { container } = render(<ThreadMessages messages={[
      { id: "a", role: "assistant", turnId: "first", content: "Answer", createdAt: new Date(2026, 8, 22).getTime(), completedAt: NaN },
      { id: "b", role: "assistant", turnId: "second", content: "Unknown", createdAt: NaN },
    ]} />);
    const times = container.querySelectorAll("[data-message-hover-time]");
    expect(times).toHaveLength(1);
    expect(times[0]).toHaveTextContent("9/22");
    const unknown = screen.getByText("Unknown").closest<HTMLElement>("[data-thread-display-unit]")!;
    expect(within(unknown).getByRole("button", { name: "Copy" })).toBeEnabled();
    expect(unknown.querySelector('button[aria-haspopup="dialog"]')).toBeNull();
  });

  it("keeps desktop side actions in a sticky rail with subtle resting timestamps and shows concise inline mobile timestamps", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 8, 24, 16));
    const createdAt = new Date(2026, 8, 23, 12).getTime();
    const completedAt = new Date(2026, 8, 24, 14, 32).getTime();

    const { container } = render(<ThreadMessages messages={[
      { id: "u", role: "user", content: "Question", createdAt },
      { id: "a", role: "assistant", content: "Long answer", createdAt, completedAt },
    ]} />);
    expect(container.querySelectorAll("[data-message-side-actions] > .message-side-actions-sticky")).toHaveLength(2);
    expect(container.querySelectorAll("[data-message-side-controls]")).toHaveLength(2);
    expect(container.querySelectorAll("[data-message-block-metadata]")).toHaveLength(2);

    const css = readFileSync(resolve(process.cwd(), "src/components/thread/message-actions.css"), "utf8");
    expect(css).toMatch(/\.message-side-actions-sticky\s*\{[^}]*position:\s*sticky;/s);
    expect(css).toMatch(/\.message-side-actions\s+\[data-message-block-metadata\]\s*\{[^}]*opacity:\s*0\.55;/s);
    cleanup();

    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(hover: none)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    const mobileView = render(<ThreadMessages messages={[
      { id: "u", role: "user", content: "Question", createdAt },
      { id: "a", role: "assistant", content: "Answer", createdAt, completedAt },
    ]} />);
    const mobileTimes = mobileView.container.querySelectorAll<HTMLTimeElement>("[data-message-mobile-actions] time[data-message-mobile-time]");
    expect(mobileTimes).toHaveLength(2);
    expect(mobileTimes[0]).toHaveTextContent("9/23");
    expect(mobileTimes[1]).toHaveTextContent("14:32");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    for (const trigger of mobileView.container.querySelectorAll("[data-message-block-copy-action], [data-message-block-menu-trigger]")) {
      expect(trigger).toHaveClass("h-11", "w-11");
    }
  });
});
