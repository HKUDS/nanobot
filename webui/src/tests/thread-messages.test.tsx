import { Profiler } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Window as HappyWindow } from "happy-dom";

import {
  assistantForkFlags,
  buildDisplayUnits,
  ThreadMessages,
  unitKeysForDisplay,
} from "@/components/thread/ThreadMessages";
import { AnswerStream } from "@/application/thread/thread-session";
import { MAX_QUOTED_CONTEXT_CHARS } from "@/components/thread/AssistantSelectionAction";
import { selectionInk } from "@/components/thread/SelectionInk";
import { AnswerStreamContext } from "@/components/thread/streaming-answer";
import { preloadMarkdownText } from "@/components/MarkdownText";
import { ToastProvider } from "@/components/ui/toast";
import * as clipboard from "@/lib/clipboard";
import { projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import { ThreadTranscript } from "@/lib/thread-transcript";
import type { UIMessage } from "@/lib/types";

vi.mock("@/components/thread/activity/DiffSyntaxHighlight", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/thread/activity/DiffSyntaxHighlight")>();
  return { ...actual, DiffSyntaxHighlight: actual.PlainDiffLines };
});

function resetScenario() {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.removeItem("nanobot-webui.settings-preferences");
}

afterEach(() => {
  resetScenario();
});

function sideActions(row: HTMLElement) {
  const actions = row.querySelector<HTMLElement>("[data-message-side-actions]");
  expect(actions).not.toBeNull();
  return actions!;
}

function assistantActionCounts(root: ParentNode = document) {
  const counts = { copy: 0, fork: 0 };
  for (const body of root.querySelectorAll("[data-assistant-message]")) {
    const row = body.closest<HTMLElement>("[data-thread-display-unit]")!;
    counts.copy += within(row).queryAllByRole("button", { name: "Copy" }).length;
    counts.fork += within(row).queryAllByRole("button", { name: "New chat from here" }).length;
  }
  return counts;
}

function summarizeUnits(units: ReturnType<typeof buildDisplayUnits>) {
  return units.map((unit) => (
    unit.type === "activity"
      ? `activity:${unit.messages.map((message) => message.id).join(",")}`
      : unit.message.id
  ));
}

describe("ThreadMessages", () => {
  it("preserves native context menus, navigation, and selection quote actions on rendered answers", async () => {
    await preloadMarkdownText();
    render(<ThreadMessages messages={[
      { id: "reply", role: "assistant", content: "[**Website**](https://example.com/?q=one#two)", createdAt: 1 },
    ]} />);
    const link = await screen.findByRole("link", { name: "Website" });
    expect(fireEvent.contextMenu(within(link).getByText("Website"))).toBe(true);
    act(() => link.focus());
    expect(fireEvent.keyDown(link, { key: "F10", shiftKey: true })).toBe(true);
    expect(link).toHaveFocus();
    expect(link).toHaveAttribute("href", "https://example.com/?q=one#two");
    expect(link).toHaveAttribute("target", "_blank");
    const navigation = (window as unknown as HappyWindow).happyDOM.settings.navigation;
    const previous = navigation.disableMainFrameNavigation;
    navigation.disableMainFrameNavigation = true;
    try {
      expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
    } finally {
      navigation.disableMainFrameNavigation = previous;
    }

    resetScenario();

    const onQuoteSelection = vi.fn();
    render(
      <ThreadMessages
        messages={[{
          id: "a1",
          role: "assistant",
          content: "The selected answer excerpt",
          createdAt: 1,
        }]}
        isStreaming={false}
        onQuoteSelection={onQuoteSelection}
      />,
    );
    const textNode = screen.getByText("The selected answer excerpt").firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 4);
    range.setEnd(textNode, 19);
    vi.spyOn(range, "getBoundingClientRect").mockReturnValue({
      left: 100,
      right: 240,
      top: 100,
      bottom: 120,
      width: 140,
      height: 20,
      x: 100,
      y: 100,
      toJSON: () => ({}),
    });
    const removeAllRanges = vi.fn();
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => range,
      toString: () => "selected answer",
      removeAllRanges,
    } as unknown as Selection);

    document.dispatchEvent(new Event("selectionchange"));
    const action = await screen.findByRole("button", { name: "Ask about selection" });
    fireEvent.click(action);

    expect(onQuoteSelection).toHaveBeenCalledWith("selected answer", { unit: "a1", start: 4, end: 19 }, true);
    expect(removeAllRanges).toHaveBeenCalled();

    fireEvent.pointerDown(screen.getByText("The selected answer excerpt"), { button: 0, pointerType: "mouse" });
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(screen.queryByRole("button", { name: "Ask about selection" })).not.toBeInTheDocument();

    fireEvent.pointerUp(window, { button: 0, pointerType: "mouse" });
    expect(await screen.findByRole("button", { name: "Ask about selection" })).toBeInTheDocument();
  });

  it("keeps replayed reasoning out of the answer when more text arrives through the row stream", async () => {
    await act(async () => { await preloadMarkdownText(); });
    const transcript = new ThreadTranscript();
    const turn = { chat_id: "chat", turn_id: "turn" };
    const replay = { persisted: true, now: 0, createId: () => crypto.randomUUID() };
    transcript.project({ ...turn, event: "user_message", starts_turn: true, turn_seq: 1, text: "Question" }, replay);
    transcript.project({ ...turn, event: "reasoning_end", turn_seq: 2, text: "Check the evidence" }, replay);
    const delta = { ...turn, event: "delta" as const, stream_id: "answer" };
    transcript.project({ ...delta, turn_seq: 3, text: "First" }, replay);
    const prior = transcript.messages.at(-1)!;
    const stream = new AnswerStream();
    render(
      <AnswerStreamContext.Provider value={stream}>
        <ThreadMessages messages={projectWebuiThreadMessages(transcript.messages)} activeTurnId="turn" isStreaming />
      </AnswerStreamContext.Provider>,
    );
    const answer = (await screen.findByText("First")).closest<HTMLElement>("[data-assistant-message]")!;
    expect(answer).not.toHaveTextContent("Check the evidence");

    transcript.project({ ...delta, turn_seq: 4, text: " second" }, { now: Date.now(), createId: replay.createId });
    act(() => { expect(stream.append(prior, transcript.messages.at(-1)!)).toBe(true); });
    await waitFor(() => expect(answer).toHaveTextContent("First second"));
    expect(answer).not.toHaveTextContent("Check the evidence");
  });

  it("updates the live answer without revisiting historical quotes and rechecks them on a structural change", async () => {
    await act(async () => { await preloadMarkdownText(); });
    const prompt: UIMessage = { id: "u", role: "user", turnId: "t", content: "Question", createdAt: 1 };
    const reply: UIMessage = {
      id: "a", role: "assistant", turnId: "t", turnPhase: "answer", content: "First", createdAt: 2,
      streamId: "stream", isStreaming: true, projectionStartSeq: 2, turnSeq: 2,
    };
    const quotedUnits = new Set<string>();
    const lookup = vi.spyOn(quotedUnits, "has");
    const list = (messages: UIMessage[]) => (
      <ThreadMessages messages={messages} activeTurnId="t" isStreaming quotedUnits={quotedUnits} />
    );
    const { rerender } = render(list([prompt, reply]));
    const row = (await screen.findByText("First")).closest("[data-thread-display-unit]");
    expect(row).not.toBeNull();
    expect(lookup).toHaveBeenCalled();
    lookup.mockClear();
    const updated = { ...reply, turnSeq: 3, content: "First second", responseInputIds: ["input"] };
    rerender(list([{ ...prompt }, updated]));
    await waitFor(() => expect(row?.textContent).toContain("First second"));
    expect(lookup).not.toHaveBeenCalled();

    // The previous answer can still carry its streaming flag during a handoff.
    const next: UIMessage = { ...prompt, id: "u2", turnId: "t2", content: "Follow up" };
    const second: UIMessage = { ...reply, id: "a2", turnId: "t2", content: "New" };
    const nextList = (text: string) => (
      <ThreadMessages messages={[prompt, updated, next, { ...second, content: text }]}
        activeTurnId="t2" isStreaming quotedUnits={quotedUnits} />
    );
    rerender(nextList("New"));
    expect(lookup).toHaveBeenCalled();
    lookup.mockClear();
    rerender(nextList("New answer"));
    await waitFor(() => expect(document.body.textContent).toContain("New answer"));
    expect(lookup).not.toHaveBeenCalled();
    expect(row?.isConnected).toBe(true);
    expect(row?.textContent).toContain("First second");
    rerender(list([{ ...prompt, content: "Edited" }, updated]));
    expect(screen.getByText("Edited")).toBeTruthy();
  });

  it("preserves mounted markdown trees across completion, next prompt, and late tool activity", async () => {
    await act(async () => {
      await preloadMarkdownText();
    });

    {
      const turnId = "turn-1";
      const streaming: UIMessage[] = [
        { id: "u1", role: "user", content: "question", createdAt: 1, turnId, turnPhase: "user" },
        {
          id: "live-answer",
          role: "assistant",
          content: "stable final answer",
          createdAt: 2,
          isStreaming: true,
          turnId,
          turnPhase: "answer",
        },
      ];
      const { container, rerender } = render(
        <ThreadMessages messages={streaming} isStreaming />,
      );
      await waitFor(
        () => expect(container.querySelector(".markdown-content")).not.toBeNull(),
        { timeout: 3_000 },
      );
      const paragraph = screen.getByText("stable final answer").closest("p");
      expect(paragraph).not.toBeNull();

      rerender(
        <ThreadMessages
          messages={[
            streaming[0],
            { ...streaming[1], id: "canonical-answer", isStreaming: false },
          ]}
          isStreaming={false}
        />,
      );
      expect(screen.getByText("stable final answer").closest("p")).toBe(paragraph);

      rerender(
        <ThreadMessages
          messages={[
            streaming[0],
            { ...streaming[1], id: "canonical-answer", isStreaming: false },
            { id: "u2", role: "user", content: "next question", createdAt: 3, turnId: "turn-2", turnPhase: "user" },
          ]}
          isStreaming
        />,
      );
      expect(screen.getByText("stable final answer").closest("p")).toBe(paragraph);
    }

    resetScenario();

    {
      const turnId = "turn-live-order";
      const prompt: UIMessage = {
        id: "u-live",
        role: "user",
        content: "research this",
        createdAt: 1,
        turnId,
        turnPhase: "user",
        turnSeq: 0,
      };
      const commentary: UIMessage = {
        id: "a-commentary",
        role: "assistant",
        content: "**I will check that.**",
        createdAt: 2,
        isStreaming: false,
        turnId,
        turnPhase: "answer",
        turnSeq: 1,
      };
      const { rerender } = render(
        <ThreadMessages messages={[prompt, commentary]} isStreaming activeTurnId={turnId} />,
      );
      const paragraph = await screen.findByText("I will check that.");
      expect(paragraph.closest("[data-testid='agent-activity-content'], .activity-shell")).toBeNull();

      rerender(
        <ThreadMessages
          messages={[
            prompt,
            commentary,
            {
              id: "tool-live",
              role: "tool",
              kind: "trace",
              content: "web_search()",
              traces: ["web_search()"],
              createdAt: 3,
              turnId,
              turnPhase: "activity",
              turnSeq: 2,
            },
          ]}
          isStreaming
          activeTurnId={turnId}
        />,
      );
      expect(screen.getByText("I will check that.")).toBe(paragraph);
      expect(screen.getByRole("button", { name: /^Searching web / })).toBeInTheDocument();
    }
  });

  it("keeps tail answers mounted on new turns and recycles historical content via intersection batches", async () => {
    {
      const completed: UIMessage[] = [
        { id: "u1", role: "user", content: "question", createdAt: 1 },
        { id: "a1", role: "assistant", content: "latest answer", createdAt: 2 },
      ];
      const { rerender } = render(
        <ThreadMessages messages={completed} isStreaming={false} />,
      );
      expect(screen.getByText("latest answer").closest(".thread-render-unit")).toBeNull();

      rerender(
        <ThreadMessages
          messages={[
            ...completed,
            { id: "u2", role: "user", content: "next question", createdAt: 3 },
          ]}
          isStreaming
        />,
      );
      expect(screen.getByText("latest answer").closest(".thread-render-unit")).toBeNull();
    }

    resetScenario();

    {
      let notify: (entries: Array<{ isIntersecting: boolean; boundingClientRect?: DOMRect }>) => void = () => {};
      vi.stubGlobal("IntersectionObserver", class {
        constructor(callback: typeof notify) { notify = callback; }
        observe() {}
        disconnect() {}
      });
      const view = render(<ThreadMessages messages={[
        { id: "u1", role: "user", content: "old question", createdAt: 1 },
        { id: "a1", role: "assistant", content: "historical answer", createdAt: 2 },
        { id: "u2", role: "user", content: "latest question", createdAt: 3 },
      ]} isStreaming={false} />);
      const unit = screen.getByText("historical answer").closest<HTMLElement>("[data-thread-display-unit]")!;
      vi.spyOn(unit, "getBoundingClientRect").mockReturnValue({ height: 240 } as DOMRect);

      // The split pane added an action row after the observer sampled the message.
      act(() => notify([{ isIntersecting: false, boundingClientRect: new DOMRect(0, 0, 640, 192) }]));
      expect(unit.style.height).toBe("240px");
      expect(unit.childElementCount).toBe(0);
      act(() => notify([{ isIntersecting: false }, { isIntersecting: true }]));
      expect(screen.getByText("historical answer")).toBeVisible();
      expect(unit.style.height).toBe("");
      act(() => notify([{ isIntersecting: true }, { isIntersecting: false }]));
      expect(unit.style.height).toBe("240px");
      expect(unit.childElementCount).toBe(0);
      act(() => notify([{ isIntersecting: true }]));
      expect(screen.getByText("historical answer")).toBeVisible();
      expect(unit.style.height).toBe("");
      expect(view.container).toHaveTextContent("old question");
    }

    resetScenario();

    {
      let notifyIntersection: (entries: Array<{ isIntersecting: boolean }>) => void = () => {};
      const resizeCallbacks: Array<ResizeObserverCallback> = [];
      vi.stubGlobal("IntersectionObserver", class {
        constructor(callback: typeof notifyIntersection) { notifyIntersection = callback; }
        observe() {}
        unobserve() {}
        disconnect() {}
      });
      vi.stubGlobal("ResizeObserver", class {
        constructor(callback: ResizeObserverCallback) { resizeCallbacks.push(callback); }
        observe() {}
        disconnect() {}
      });
      const rootStyle = document.documentElement.style;
      const previousSize = rootStyle.getPropertyValue("--text-reading-size");
      rootStyle.setProperty("--text-reading-size", "16px");
      try {
        const view = render(<ThreadMessages messages={[
          { id: "u1", role: "user", content: "old question", createdAt: 1 },
          { id: "a1", role: "assistant", content: "historical answer", createdAt: 2 },
          { id: "u2", role: "user", content: "latest question", createdAt: 3 },
        ]} isStreaming={false} />);
        const list = view.container.firstElementChild as HTMLElement;
        const triggerResize = (width: number) => {
          const entry = { target: list, contentRect: { width, height: 600 } } as unknown as ResizeObserverEntry;
          for (const callback of resizeCallbacks) callback([entry], {} as ResizeObserver);
        };
        act(() => triggerResize(800));

        const unit = screen.getByText("historical answer").closest<HTMLElement>("[data-thread-display-unit]")!;
        vi.spyOn(unit, "getBoundingClientRect").mockReturnValue({ height: 240, width: 800 } as DOMRect);

        act(() => notifyIntersection([{ isIntersecting: false }]));
        expect(unit.style.height).toBe("240px");

        const getComputedStyleSpy = vi.spyOn(window, "getComputedStyle");
        act(() => {
          triggerResize(600);
          triggerResize(500);
          triggerResize(400);
        });
        const readingStyleCalls = () => getComputedStyleSpy.mock.calls.filter(
          ([target]) => target === list || target === document.documentElement,
        );
        expect(readingStyleCalls()).toHaveLength(0);
        expect(unit.style.height).toBe("320px");
        await waitFor(() => expect(unit.style.height).toBe("480px"));
        expect(readingStyleCalls()).toHaveLength(0);

        act(() => {
          rootStyle.setProperty("--text-reading-size", "24px");
        });
        await waitFor(() => expect(unit.style.height).toBe("720px"));
      } finally {
        if (previousSize) rootStyle.setProperty("--text-reading-size", previousSize);
        else rootStyle.removeProperty("--text-reading-size");
      }
    }
  });

  it("keeps optimistic and guided turn timers accurate across clock skew and activity transitions", () => {
    for (const clockSkewMs of [0, -13_000, -14_000, -15_000, 15_000]) {
      vi.useFakeTimers();
      const now = new Date("2026-08-13T10:00:05.000Z").getTime();
      vi.setSystemTime(now);
      const prompt: UIMessage = {
        id: "u-optimistic",
        role: "user",
        content: "check this",
        turnId: "turn-optimistic",
        turnPhase: "user",
        deliveryStatus: "sending",
        createdAt: now,
      };
      const { rerender } = render(
        <ThreadMessages messages={[prompt]} isStreaming activeTurnId="turn-optimistic" />,
      );
      expect(screen.getByRole("status", { name: "Thinking" }), `skew=${clockSkewMs} initial`).toBeInTheDocument();

      rerender(
        <ThreadMessages
          messages={[{ ...prompt, deliveryStatus: "accepted" }]}
          isStreaming
          activeTurnId="turn-optimistic"
          runStartedAt={(now + clockSkewMs) / 1000}
        />,
      );
      expect(screen.getByRole("status", { name: "Thinking" }), `skew=${clockSkewMs} accepted`).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(1000); });

      rerender(
        <ThreadMessages
          messages={[
            { ...prompt, deliveryStatus: "accepted" },
            {
              id: "t-optimistic",
              role: "tool",
              kind: "trace",
              content: "web_search()",
              traces: ["web_search()"],
              turnId: "turn-optimistic",
              turnPhase: "activity",
              createdAt: now,
            },
          ]}
          isStreaming
          activeTurnId="turn-optimistic"
          runStartedAt={(now + clockSkewMs) / 1000}
        />,
      );
      expect(screen.getByRole("button", { name: /^Searching web 1s/ }), `skew=${clockSkewMs} after trace`).toBeInTheDocument();
      resetScenario();
    }

    {
      vi.useFakeTimers();
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      render(
        <ThreadMessages
          messages={[
            { id: "original", role: "user", content: "research this", turnId: "original-turn", createdAt: now - 30_000 },
            { id: "guidance", role: "user", content: "also check this", turnId: "guidance-turn", createdAt: now },
          ]}
          isStreaming
          activeTurnId="original-turn"
          runStartedAt={(now - 43_000) / 1000}
        />,
      );
      expect(screen.getByRole("status", { name: "Thinking 30s" })).toBeInTheDocument();
    }

    resetScenario();

    {
      vi.useFakeTimers();
      const startedAt = 1_700_000_000_000;
      vi.setSystemTime(startedAt + 230_000);
      const messages: UIMessage[] = [
        { id: "u1", role: "user", content: "run it", turnId: "turn-1", turnPhase: "user", turnSeq: 1, createdAt: startedAt },
        {
          id: "t1",
          role: "tool",
          kind: "trace",
          content: "exec()",
          traces: ["exec()"],
          turnId: "turn-1",
          turnPhase: "activity",
          turnSeq: 2,
          createdAt: startedAt + 220_000,
        },
      ];
      const units = buildDisplayUnits(messages);
      expect(units[1].type === "activity" ? units[1].startedAtMs : undefined).toBe(startedAt);

      render(<ThreadMessages messages={messages} isStreaming />);
      expect(screen.getByRole("button", { name: /^Running command/ })).toHaveTextContent("Running command 3m 50s");
    }

    resetScenario();

    {
      vi.useFakeTimers();
      const startedAt = 1_700_000_000_000;
      vi.setSystemTime(startedAt + 215_000);
      const messages: UIMessage[] = [
        {
          id: "u-original",
          role: "user",
          content: "research this",
          turnId: "turn-original",
          turnPhase: "user",
          turnSeq: 0,
          createdAt: startedAt,
        },
        {
          id: "t-original",
          role: "tool",
          kind: "trace",
          content: "web_search()",
          traces: ["web_search()"],
          turnId: "turn-original",
          turnPhase: "activity",
          turnSeq: 1,
          createdAt: startedAt + 500,
        },
        {
          id: "a-original",
          role: "assistant",
          content: "Continuing the search.",
          latencyMs: 1_000,
          turnId: "turn-original",
          turnPhase: "answer",
          turnSeq: 2,
          createdAt: startedAt + 1_000,
        },
        {
          id: "u-guidance",
          role: "user",
          content: "How is it going?",
          turnId: "turn-guidance",
          turnPhase: "user",
          turnSeq: 0,
          createdAt: startedAt + 215_000,
        },
      ];
      render(
        <ThreadMessages
          messages={messages}
          isStreaming
          activeTurnId="turn-original"
          runStartedAt={startedAt / 1000}
        />,
      );
      expect(screen.getByRole("button", { name: /^Searching web/ })).toHaveTextContent("Searching web 3m 35s");
      expect(screen.queryByText("Worked 1s")).not.toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Thinking 3m 35s" })).not.toBeInTheDocument();
    }
  });

  it("keeps live turn progress for empty answer frames and automation turns", () => {
    {
      render(
        <ThreadMessages
          messages={[
            { id: "user", role: "user", content: "check", turnId: "turn", createdAt: 1 },
            { id: "empty", role: "assistant", content: "", isStreaming: true, turnId: "turn", turnPhase: "answer", createdAt: 2 },
          ]}
          isStreaming
          activeTurnId="turn"
        />,
      );
      expect(screen.getByRole("status", { name: /^Thinking / })).toBeInTheDocument();
      expect(screen.queryByTestId("activity-reasoning-marker")).not.toBeInTheDocument();
      expect(screen.queryByTestId("trajectory-reasoning-row")).not.toBeInTheDocument();
    }

    resetScenario();

    {
      vi.useFakeTimers();
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const messages: UIMessage[] = [
        { id: "old-tool", role: "tool", kind: "trace", content: "old_search()", turnId: "old-turn", createdAt: now - 11_000 },
        { id: "previous", role: "assistant", content: "Previous answer", turnId: "old-turn", createdAt: now - 10_000 },
        { id: "empty", role: "assistant", content: "", isStreaming: true, turnId: "automation", turnPhase: "answer", createdAt: now },
      ];
      const { rerender } = render(
        <ThreadMessages messages={messages} isStreaming activeTurnId="automation" runStartedAt={(now - 3_000) / 1000} />,
      );
      expect(screen.getByRole("status", { name: "Thinking 3s" })).toBeInTheDocument();
      expect(screen.queryByTestId("activity-reasoning-marker")).not.toBeInTheDocument();
      expect(screen.queryByTestId("trajectory-reasoning-row")).not.toBeInTheDocument();

      rerender(<ThreadMessages messages={[
        ...messages,
        { id: "tool", role: "tool", kind: "trace", content: "web_search(query)", turnId: "automation", createdAt: now },
      ]} isStreaming activeTurnId="automation" runStartedAt={(now - 3_000) / 1000} />);
      expect(screen.getByRole("button", { name: "Searching web 3s" })).toHaveAttribute("aria-expanded", "false");
      expect(screen.getByTestId("latest-activity-wheel")).toBeInTheDocument();
      expect(screen.queryByTestId("activity-reasoning-marker")).not.toBeInTheDocument();
      expect(screen.queryByTestId("trajectory-reasoning-row")).not.toBeInTheDocument();
    }
  });

  it("projects turns in causal order with stable keys across live and replayed sequences", () => {
    {
      const turnId = "turn-causal-order";
      const messages: UIMessage[] = [
        { id: "u1", role: "user", content: "inspect this", turnId, turnPhase: "user", turnSeq: 0, createdAt: 1 },
        { id: "a1", role: "assistant", content: "I will inspect it.", turnId, turnPhase: "answer", turnSeq: 1, createdAt: 2 },
        { id: "a2", role: "assistant", content: "Inspection complete.", turnId, turnPhase: "answer", turnSeq: 4, createdAt: 5 },
        { id: "t1", role: "tool", kind: "trace", content: "shell()", traces: ["shell()"], turnId, turnPhase: "activity", turnSeq: 2, createdAt: 3 },
        { id: "r1", role: "assistant", content: "", reasoning: "checking output", turnId, turnPhase: "reasoning", turnSeq: 3, createdAt: 4 },
      ];
      expect(summarizeUnits(buildDisplayUnits(messages))).toEqual([
        "u1",
        "a1",
        "activity:t1,r1",
        "a2",
      ]);

      const { rerender } = render(
        <ThreadMessages messages={messages} isStreaming activeTurnId={turnId} />,
      );
      const firstAnswer = screen.getByText("I will inspect it.");
      const finalAnswer = screen.getByText("Inspection complete.");
      const liveActivity = screen.getByRole("button", { name: /^Thinking / });
      expect(firstAnswer.compareDocumentPosition(liveActivity) & Node.DOCUMENT_POSITION_FOLLOWING)
        .toBeTruthy();
      expect(liveActivity.compareDocumentPosition(finalAnswer) & Node.DOCUMENT_POSITION_FOLLOWING)
        .toBeTruthy();

      rerender(<ThreadMessages messages={messages} isStreaming={false} activeTurnId={null} />);
      const firstRow = firstAnswer.closest<HTMLElement>("[data-thread-display-unit]")!;
      const finalRow = finalAnswer.closest<HTMLElement>("[data-thread-display-unit]")!;
      expect(within(sideActions(firstRow)).getByRole("button", { name: "Copy" })).toBeInTheDocument();
      const finalActions = sideActions(finalRow);
      expect(finalActions).toHaveAttribute("data-side", "left");
      expect(within(finalActions).queryByRole("button", { name: /worked/i })).not.toBeInTheDocument();
      const completedActivity = screen.getByRole("button", { name: /^Worked/ });
      expect(completedActivity).toHaveAttribute("aria-expanded", "false");
      expect(firstAnswer.compareDocumentPosition(completedActivity) & Node.DOCUMENT_POSITION_FOLLOWING)
        .toBeTruthy();
      expect(completedActivity.compareDocumentPosition(finalAnswer) & Node.DOCUMENT_POSITION_FOLLOWING)
        .toBeTruthy();
      expect(screen.queryByRole("button", { name: "Message actions" })).not.toBeInTheDocument();
    }

    resetScenario();

    {
      const liveUnits = buildDisplayUnits([
        { id: "optimistic-user", role: "user", content: "go", turnId: "turn-1", turnPhase: "user", turnSeq: 0, createdAt: 1 },
        { id: "live-a1", role: "assistant", content: "first answer slice", turnId: "turn-1", turnPhase: "answer", turnSeq: 2, createdAt: 2 },
        { id: "live-a2", role: "assistant", content: "second answer slice", turnId: "turn-1", turnPhase: "answer", turnSeq: 20, createdAt: 3 },
      ]);
      const replayUnits = buildDisplayUnits([
        { id: "replayed-user", role: "user", content: "go", turnId: "turn-1", turnPhase: "user", turnSeq: 10, createdAt: 10 },
        { id: "replayed-a1", role: "assistant", content: "first answer slice", turnId: "turn-1", turnPhase: "answer", turnSeq: 11, createdAt: 11 },
        { id: "replayed-a2", role: "assistant", content: "second answer slice", turnId: "turn-1", turnPhase: "answer", turnSeq: 99, createdAt: 12 },
      ]);
      expect(unitKeysForDisplay(liveUnits)).toEqual(unitKeysForDisplay(replayUnits));
      expect(unitKeysForDisplay(liveUnits)).toEqual([
        "turn-turn-1-user",
        "turn-turn-1-answer-1",
      ]);
    }

    {
      const units = buildDisplayUnits([
        {
          id: "web-1",
          role: "tool",
          kind: "trace",
          content: "Searching query: 2026 Counter-Strike 2 Major location",
          traces: ["Searching query: 2026 Counter-Strike 2 Major location"],
          turnId: "turn-major",
          turnSeq: 3,
          activitySegmentId: "seg-1",
          createdAt: 1,
        },
        {
          id: "answer",
          role: "assistant",
          content: "Yep — IEM Cologne Major 2026 is in Cologne.",
          isStreaming: true,
          turnId: "turn-major",
          turnSeq: 84,
          createdAt: 3,
        },
        {
          id: "web-2",
          role: "tool",
          kind: "trace",
          content: "Searching query: site:counter-strike.net majors 2026",
          traces: ["Searching query: site:counter-strike.net majors 2026"],
          turnId: "turn-major",
          turnSeq: 83,
          activitySegmentId: "seg-2",
          createdAt: 2,
        },
      ]);
      expect(units).toHaveLength(2);
      expect(summarizeUnits(units)).toEqual(["activity:web-1,web-2", "answer"]);
    }

    {
      const units = buildDisplayUnits([
        { id: "u1", role: "user", content: "one", turnId: "turn-1", createdAt: 1 },
        { id: "a1", role: "assistant", content: "answer one", turnId: "turn-1", createdAt: 2 },
        { id: "t2", role: "tool", kind: "trace", content: "search()", traces: ["search()"], turnId: "turn-2", createdAt: 3 },
        { id: "a2", role: "assistant", content: "answer two", turnId: "turn-2", createdAt: 4 },
      ]);
      expect(units.map((unit) => unit.type === "message" ? unit.message.id : "activity")).toEqual([
        "u1",
        "a1",
        "activity",
        "a2",
      ]);
    }
  });

  it("groups contiguous activity across segment ids while preserving trailing activity and pre-tool preludes", () => {
    {
      const units = buildDisplayUnits([
        { id: "r1", role: "assistant", content: "", reasoning: "first pass", activitySegmentId: "seg-1", createdAt: 1 },
        {
          id: "t1",
          role: "tool",
          kind: "trace",
          content: "edit_file()",
          traces: ["edit_file()"],
          fileEdits: [{
            call_id: "call-edit",
            tool: "edit_file",
            path: "foo.txt",
            phase: "end",
            added: 2,
            deleted: 1,
            status: "done",
          }],
          activitySegmentId: "seg-1",
          createdAt: 2,
        },
        { id: "r2", role: "assistant", content: "", reasoning: "second pass", activitySegmentId: "seg-2", createdAt: 3 },
      ]);
      expect(units).toHaveLength(1);
      expect(summarizeUnits(units)).toEqual(["activity:r1,t1,r2"]);
    }

    {
      const units = buildDisplayUnits([
        { id: "r1", role: "assistant", content: "", reasoning: "first pass", activitySegmentId: "seg-1", createdAt: 1 },
        { id: "t1", role: "tool", kind: "trace", content: "read_file()", traces: ["read_file()"], activitySegmentId: "seg-1", createdAt: 2 },
        { id: "r2", role: "assistant", content: "", reasoning: "second pass", activitySegmentId: "seg-2", createdAt: 3 },
        { id: "t2", role: "tool", kind: "trace", content: "grep()", traces: ["grep()"], activitySegmentId: "seg-2", createdAt: 4 },
      ]);
      expect(units).toHaveLength(1);
      expect(summarizeUnits(units)).toEqual(["activity:r1,t1,r2,t2"]);
    }

    {
      const units = buildDisplayUnits([
        { id: "r1", role: "assistant", content: "", reasoning: "I should do a fresh search.", activitySegmentId: "seg-1", createdAt: 1 },
        { id: "a1", role: "assistant", content: "Let me search the latest data.", createdAt: 2 },
        {
          id: "t1",
          role: "tool",
          kind: "trace",
          content: "Searching query: HKUDS/nanobot GitHub stars",
          traces: ["Searching query: HKUDS/nanobot GitHub stars"],
          activitySegmentId: "seg-2",
          createdAt: 3,
        },
      ]);
      expect(units).toHaveLength(3);
      expect(summarizeUnits(units)).toEqual(["activity:r1", "a1", "activity:t1"]);
      expect(units[1]).toMatchObject({
        type: "message",
        message: { id: "a1", content: "Let me search the latest data." },
      });
    }

    {
      const units = buildDisplayUnits([
        { id: "thought", role: "assistant", content: "", reasoning: "I should verify the current event details.", activitySegmentId: "seg-major", createdAt: 1 },
        { id: "answer", role: "assistant", content: "Yep — IEM Cologne Major 2026 is in Cologne.", latencyMs: 20_000, createdAt: 2 },
        {
          id: "web",
          role: "tool",
          kind: "trace",
          content: "Searching query: site:counter-strike.net majors 2026",
          traces: ["Searching query: site:counter-strike.net majors 2026"],
          activitySegmentId: "seg-major",
          createdAt: 3,
        },
        { id: "next-user", role: "user", content: "看一下目前的赛果，整个表哥", createdAt: 4 },
      ]);
      expect(units).toHaveLength(4);
      expect(summarizeUnits(units)).toEqual(["activity:thought", "answer", "activity:web", "next-user"]);
    }

    {
      const units = buildDisplayUnits([
        { id: "prelude", role: "assistant", content: "", reasoning: "I will inspect first.", isStreaming: false, activitySegmentId: "seg-1", createdAt: 1 },
        { id: "tool", role: "tool", kind: "trace", content: 'exec({"cmd":"ls"})', traces: ['exec({"cmd":"ls"})'], activitySegmentId: "seg-1", createdAt: 2 },
        { id: "final", role: "assistant", content: "Done. Open index.html to play.", createdAt: 3 },
      ]);
      expect(units).toHaveLength(2);
      expect(summarizeUnits(units)).toEqual(["activity:prelude,tool", "final"]);
      expect(units[1]).toMatchObject({
        type: "message",
        message: { id: "final", content: "Done. Open index.html to play." },
      });
    }
  });

  it("ignores empty answer frames without splitting activity and preserves source counts", () => {
    for (const isStreaming of [false, true]) {
      const turnId = "turn-empty-answer-frame";
      const segmentId = "activity-1";
      const messages: UIMessage[] = [
        { id: "user", role: "user", content: "reply ok, then check", turnId, turnPhase: "user", turnSeq: 1, createdAt: 1 },
        {
          id: "reasoning-before",
          role: "assistant",
          content: "",
          reasoning: "Planning confirmation",
          activitySegmentId: segmentId,
          turnId,
          turnPhase: "reasoning",
          turnSeq: 3,
          createdAt: 2,
        },
        {
          id: "ok",
          role: "assistant",
          content: "ok",
          reasoning: "Preparing first query",
          activitySegmentId: segmentId,
          turnId,
          turnPhase: "answer",
          turnSeq: 7,
          createdAt: 3,
        },
        {
          id: "first-tool",
          role: "tool",
          kind: "trace",
          content: "first()",
          traces: ["first()"],
          activitySegmentId: segmentId,
          turnId,
          turnPhase: "activity",
          turnSeq: 9,
          createdAt: 4,
        },
        { id: "empty-answer-frame", role: "assistant", content: "", isStreaming, turnId, turnPhase: "answer", turnSeq: 10, createdAt: 5 },
        {
          id: "second-tool",
          role: "tool",
          kind: "trace",
          content: "second()",
          traces: ["second()"],
          activitySegmentId: segmentId,
          turnId,
          turnPhase: "activity",
          turnSeq: 12,
          createdAt: 6,
        },
        {
          id: "final",
          role: "assistant",
          content: "finished",
          reasoning: "Summarizing result",
          activitySegmentId: segmentId,
          turnId,
          turnPhase: "answer",
          turnSeq: 113,
          createdAt: 7,
        },
      ];

      const units = buildDisplayUnits(messages);
      expect(summarizeUnits(units), `streaming=${isStreaming}`).toEqual([
        "user",
        "activity:reasoning-before,ok-reasoning",
        "ok",
        "activity:first-tool,second-tool,final-reasoning",
        "final",
      ]);
      expect(units.map((unit) => unit.sourceMessageCount), `streaming=${isStreaming}`).toEqual([1, 1, 1, 3, 1]);

      render(<ThreadMessages messages={messages} isStreaming={false} />);
      const ok = screen.getByText("ok");
      const final = screen.getByText("finished");
      expect(ok.compareDocumentPosition(final) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const activities = screen.getAllByRole("button", { name: /^Worked/ });
      expect(activities).toHaveLength(2);
      expect(activities[0].compareDocumentPosition(ok) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(ok.compareDocumentPosition(activities[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(activities[1].compareDocumentPosition(final) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      fireEvent.click(activities[1]);
      expect(screen.getByTestId("agent-activity-content")).toHaveTextContent("First");
      expect(screen.getByTestId("agent-activity-content")).toHaveTextContent("Second");

      resetScenario();

      const emptyFrame: UIMessage = {
        id: "empty",
        role: "assistant",
        content: "",
        isStreaming,
        turnPhase: "answer",
        createdAt: 2,
      };
      expect(buildDisplayUnits([
        { id: "a1", role: "assistant", content: "first", createdAt: 1 },
        emptyFrame,
        { id: "a2", role: "assistant", content: "second", createdAt: 3 },
      ]), `streaming=${isStreaming} between answers`).toMatchObject([{
        type: "message",
        message: { content: "first\n\nsecond" },
        sourceMessageCount: 3,
      }]);

      expect(buildDisplayUnits([
        { id: "user", role: "user", content: "hello", createdAt: 1 },
        emptyFrame,
      ]), `streaming=${isStreaming} after user`).toMatchObject([{
        type: "message",
        message: { id: "user" },
        sourceMessageCount: 2,
      }]);

      expect(buildDisplayUnits([
        { ...emptyFrame, turnId: "original" },
        { id: "guidance", role: "user", content: "also check", turnId: "guidance", createdAt: 3 },
        { id: "answer", role: "assistant", content: "done", turnId: "guidance", createdAt: 4 },
      ]), `streaming=${isStreaming} leading`).toMatchObject([
        { type: "message", message: { id: "guidance" }, sourceMessageCount: 2 },
        { type: "message", message: { id: "answer" }, sourceMessageCount: 1 },
      ]);

      expect(buildDisplayUnits([
        { id: "user", role: "user", content: "check", createdAt: 1 },
        { id: "compact", role: "assistant", kind: "compaction", content: "", compaction: { id: "compact", phase: "started" }, createdAt: 2 },
        emptyFrame,
      ]), `streaming=${isStreaming} after compaction`).toMatchObject([
        { type: "message", message: { id: "user" }, sourceMessageCount: 1 },
        { type: "message", message: { id: "compact" }, sourceMessageCount: 2 },
      ]);
    }
  });

  it("keeps completed file edits visible across display modes and marks streaming edits as live", () => {
    for (const fileEditDisplayMode of ["diff", "collapsed_diff"] as const) {
      localStorage.setItem(
        "nanobot-webui.settings-preferences",
        JSON.stringify({ fileEditDisplayMode }),
      );
      const messages: UIMessage[] = [
        { id: "user", role: "user", content: "edit the file", createdAt: 1 },
        { id: "before", role: "assistant", content: "", reasoning: "Before edit", createdAt: 2 },
        {
          id: "edit", role: "tool", kind: "trace", content: "edit_file()", createdAt: 3,
          traces: ["edit_file()"],
          fileEdits: [{
            call_id: "edit-call", tool: "edit_file", path: "src/app.tsx", phase: "end",
            added: 1, deleted: 1, status: "done",
            diff: {
              format: "unified", context: 3, truncated: false,
              text: "--- a/src/app.tsx\n+++ b/src/app.tsx\n@@ -1 +1 @@\n-old\n+new\n",
            },
          }],
        },
        { id: "after", role: "assistant", content: "", reasoning: "After edit", createdAt: 4 },
        { id: "answer", role: "assistant", content: "File updated", latencyMs: 5_000, createdAt: 5 },
      ];
      try {
        const { container, rerender } = render(<ThreadMessages messages={messages} isStreaming />);
        rerender(<ThreadMessages messages={messages} isStreaming={false} />);
        const activeElements = (testId: string) =>
          screen.queryAllByTestId(testId).filter((el) => !el.closest("[inert]"));
        const ensureDiffExpanded = () => {
          if (fileEditDisplayMode === "collapsed_diff" && activeElements("file-edit-diff").length === 0) {
            const toggles = activeElements("file-edit-diff-toggle");
            expect(toggles, `mode=${fileEditDisplayMode}`).toHaveLength(1);
            fireEvent.click(toggles[0]);
          }
        };
        const assertVisibleDiff = (expectOutsideExpandedActivity: boolean) => {
          ensureDiffExpanded();
          const diffs = activeElements("file-edit-diff");
          expect(diffs, `mode=${fileEditDisplayMode}`).toHaveLength(1);
          const diff = diffs[0];
          expect(diff, `mode=${fileEditDisplayMode}`).toBeVisible();
          const fileRefs = activeElements("activity-file-reference");
          expect(fileRefs, `mode=${fileEditDisplayMode}`).toHaveLength(1);
          expect(fileRefs[0], `mode=${fileEditDisplayMode}`).toHaveTextContent("src/app.tsx");
          if (expectOutsideExpandedActivity) {
            expect(diff.closest('[aria-hidden="true"], [inert], [data-testid="agent-activity-content"]'))
              .toBeNull();
          } else {
            expect(diff.closest('[data-testid="agent-activity-content"]')).not.toBeNull();
          }
          expect(screen.getByText("File updated")).toBeVisible();
          return diff;
        };
        assertVisibleDiff(true);
        const disclosure = screen.getByRole("button", { name: "Worked 5s" });
        expect(disclosure).toHaveAttribute("aria-expanded", "false");
        const detailsId = disclosure.getAttribute("aria-controls")!;
        expect(container.querySelectorAll(`[id="${detailsId}"]`)).toHaveLength(1);
        fireEvent.click(disclosure);
        const diff = assertVisibleDiff(false);
        expect(screen.getByText("Before edit").compareDocumentPosition(diff)
          & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(diff.compareDocumentPosition(screen.getByText("After edit"))
          & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        fireEvent.click(screen.getAllByRole("button", { name: /Worked 5s.*Collapse activity/ })[0]);
        assertVisibleDiff(true);
        expect(screen.getByText("Before edit").closest('[aria-hidden="true"][inert]')).not.toBeNull();
        expect(screen.getByText("After edit").closest('[aria-hidden="true"][inert]')).not.toBeNull();

        rerender(<ThreadMessages messages={[messages[0], messages[2], messages[4]]} isStreaming={false} />);
        assertVisibleDiff(true);
      } finally {
        resetScenario();
      }
    }

    {
      render(<ThreadMessages messages={[
        { id: "r1", role: "assistant", content: "", reasoning: "first pass", reasoningStreaming: true, activitySegmentId: "seg-1", createdAt: 1 },
        {
          id: "t1",
          role: "tool",
          kind: "trace",
          content: "edit_file()",
          traces: ["edit_file()"],
          fileEdits: [{
            call_id: "call-edit",
            tool: "edit_file",
            path: "foo.txt",
            phase: "start",
            added: 4,
            deleted: 1,
            approximate: true,
            status: "editing",
          }],
          activitySegmentId: "seg-1",
          createdAt: 2,
        },
        { id: "r2", role: "assistant", content: "", reasoning: "second pass", reasoningStreaming: true, activitySegmentId: "seg-2", createdAt: 3 },
      ]} isStreaming />);

      fireEvent.click(screen.getByRole("button", { name: /^Running in parallel / }));
      const content = within(screen.getByTestId("agent-activity-content"));
      const fileRef = content.getByTestId("activity-file-reference");
      expect(fileRef).toHaveTextContent("foo.txt");
      expect(within(fileRef.parentElement!).getByText("Editing")).toBeInTheDocument();
      expect(within(fileRef.parentElement!).queryByText("Edited")).not.toBeInTheDocument();
    }
  });

  it("folds completed activity reasoning and latency into a toggleable disclosure above the answer", async () => {
    {
      const messages: UIMessage[] = [
        { id: "r1", role: "assistant", content: "", reasoning: "thinking", reasoningStreaming: false, isStreaming: true, createdAt: 1_000 },
        { id: "t1", role: "tool", kind: "trace", content: "search()", traces: ["search()"], createdAt: 2_000 },
        { id: "r2", role: "assistant", content: "", reasoning: "more thinking", reasoningStreaming: false, isStreaming: true, createdAt: 3_000 },
        { id: "a1", role: "assistant", content: "final answer", latencyMs: 16_000, createdAt: 4_000 },
      ];
      const { container } = render(
        <ThreadMessages messages={messages} isStreaming={false} />,
      );
      const rows = Array.from(container.firstElementChild?.children ?? []);

      expect(rows).toHaveLength(2);
      for (const className of ["mt-2", "mt-4", "mt-5"]) {
        expect(rows[0]).not.toHaveClass(className);
      }
      expect(rows[1]).not.toHaveClass("mt-4");
      const answerRow = screen.getByText("final answer")
        .closest<HTMLElement>("[data-thread-display-unit]")!;
      const disclosure = within(rows[0] as HTMLElement).getByRole("button", { name: "Worked 16s" });
      expect(within(sideActions(answerRow)).queryByRole("button", { name: /worked/i })).not.toBeInTheDocument();
      expect(disclosure).toHaveAttribute("aria-expanded", "false");
      expect(disclosure).toHaveAttribute("aria-controls");
      expect(rows[0].compareDocumentPosition(rows[1]) & Node.DOCUMENT_POSITION_FOLLOWING)
        .toBeTruthy();

      fireEvent.click(disclosure);

      expect(disclosure).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByTestId("agent-activity-content")).toBeInTheDocument();
      const collapse = screen.getByRole("button", { name: /Worked 16s.*Collapse activity/ });
      expect(collapse).toBe(disclosure);
      fireEvent.click(collapse);

      expect(screen.queryByTestId("agent-activity-content")).not.toBeInTheDocument();
      expect(disclosure).toHaveAttribute("aria-expanded", "false");
    }

    resetScenario();

    {
      const messages: UIMessage[] = [
        { id: "r1", role: "assistant", content: "", reasoning: "search plan", reasoningStreaming: false, createdAt: 1 },
        { id: "t1", role: "tool", kind: "trace", content: "web_search()", traces: ["web_search()"], createdAt: 2 },
        { id: "a1", role: "assistant", content: "final answer", reasoning: "summarize results", reasoningStreaming: false, latencyMs: 9_200, createdAt: 3 },
      ];
      const units = buildDisplayUnits(messages);
      expect(units).toHaveLength(2);
      expect(summarizeUnits(units)).toEqual(["activity:r1,t1,a1-reasoning", "a1"]);
      expect(units[0].type === "activity" ? units[0].messages.at(-1)?.latencyMs : undefined).toBe(9_200);
      expect(units[1]).toMatchObject({ type: "message", message: { id: "a1", content: "final answer" } });
      if (units[1].type === "message") {
        expect(units[1].message).not.toHaveProperty("reasoning");
      }

      render(<ThreadMessages messages={messages} isStreaming={false} />);
      expect(screen.queryByRole("button", { name: /^thinking$/i })).not.toBeInTheDocument();
      const disclosure = screen.getByRole("button", { name: "Worked 9s" });
      expect(disclosure).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(disclosure);
      expect(screen.getByTestId("agent-activity-content")).toBeInTheDocument();
      expect(screen.getByText("final answer")).toBeInTheDocument();
    }

    resetScenario();

    {
      const messages: UIMessage[] = [
        { id: "r1", role: "assistant", content: "", reasoning: "plan", reasoningStreaming: false, latencyMs: 3_000, createdAt: 1 },
        { id: "t1", role: "tool", kind: "trace", content: "shell()", traces: ["shell()"], createdAt: 2 },
        { id: "a1", role: "assistant", content: "done", latencyMs: 20_000, createdAt: 3 },
      ];
      const units = buildDisplayUnits(messages);
      expect(units[0].type === "activity" ? units[0].turnLatencyMs : undefined).toBe(20_000);

      render(<ThreadMessages messages={messages} isStreaming={false} />);
      expect(screen.getByRole("button", { name: "Worked 20s" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Worked 3s" })).not.toBeInTheDocument();
    }

    resetScenario();

    {
      render(<ThreadMessages messages={[
        { id: "r1", role: "assistant", content: "", reasoning: "search plan", reasoningStreaming: false, createdAt: 1 },
        { id: "t1", role: "tool", kind: "trace", content: "web_search()", traces: ["web_search()"], createdAt: 1 },
        { id: "a1", role: "assistant", content: "final answer", latencyMs: 14_800, createdAt: 1 },
      ]} isStreaming={false} />);
      expect(screen.getByRole("button", { name: "Worked 15s" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Worked 0s" })).not.toBeInTheDocument();
    }
  });

  it("keeps streamed and late activity properly positioned relative to assistant answers", () => {
    {
      const messages: UIMessage[] = [
        { id: "t0", role: "tool", kind: "trace", content: "Thinking", traces: ["Thinking"], activitySegmentId: "seg-live", createdAt: 1 },
        { id: "a1", role: "assistant", content: "partial answer", isStreaming: true, createdAt: 2 },
        {
          id: "t1",
          role: "tool",
          kind: "trace",
          content: "Reading api.github.com/repos/NousResearch/hermes-agent",
          traces: ["Reading api.github.com/repos/NousResearch/hermes-agent"],
          activitySegmentId: "seg-live",
          createdAt: 3,
        },
      ];
      const units = buildDisplayUnits(messages);
      expect(units).toHaveLength(3);
      expect(summarizeUnits(units)).toEqual(["activity:t0", "a1", "activity:t1"]);

      render(<ThreadMessages messages={messages} isStreaming />);
      const answer = screen.getByText("partial answer");
      const liveActivity = screen.getByRole("button", { name: /working/i });
      expect(answer.closest("[data-testid='agent-activity-content'], .activity-shell")).toBeNull();
      expect(answer.compareDocumentPosition(liveActivity) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    resetScenario();

    {
      const messages: UIMessage[] = [
        { id: "r1", role: "assistant", content: "", reasoning: "checking weather", activitySegmentId: "seg-late", createdAt: 1 },
        { id: "a1", role: "assistant", content: "Hong Kong is hot today.", latencyMs: 161_000, createdAt: 2 },
        {
          id: "t1",
          role: "tool",
          kind: "trace",
          content: "Reading hko.gov.hk/en/wxinfo/currwx/current.htm",
          traces: ["Reading hko.gov.hk/en/wxinfo/currwx/current.htm"],
          activitySegmentId: "seg-late",
          createdAt: 3,
        },
      ];
      const units = buildDisplayUnits(messages);
      expect(units).toHaveLength(3);
      expect(summarizeUnits(units)).toEqual(["activity:r1", "a1", "activity:t1"]);

      render(<ThreadMessages messages={messages} isStreaming={false} />);
      const answer = screen.getByText("Hong Kong is hot today.");
      const row = answer.closest<HTMLElement>("[data-thread-display-unit]")!;
      const activities = screen.getAllByRole("button", { name: /^Worked/ });
      expect(activities).toHaveLength(2);
      expect(activities[0].compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(answer.compareDocumentPosition(activities[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(within(sideActions(row)).queryByRole("button", { name: /worked/i })).not.toBeInTheDocument();
    }

    resetScenario();

    {
      render(<ThreadMessages messages={[
        { id: "user", role: "user", content: "最近科隆major开打了，你知道不？", createdAt: 1 },
        { id: "thought", role: "assistant", content: "", reasoning: "I should verify the current event details.", activitySegmentId: "seg-major", createdAt: 2 },
        { id: "answer", role: "assistant", content: "知道，IEM Cologne Major 2026 今天开打了。", latencyMs: 18_000, createdAt: 3 },
        {
          id: "web",
          role: "tool",
          kind: "trace",
          content: "Searching query: 2026 Cologne Major esports started 科隆 Major 开打了 2026",
          traces: ["Searching query: 2026 Cologne Major esports started 科隆 Major 开打了 2026"],
          activitySegmentId: "seg-major",
          createdAt: 4,
        },
      ]} isStreaming={false} />);
      const answer = screen.getByText("知道，IEM Cologne Major 2026 今天开打了。");
      const activities = screen.getAllByRole("button", { name: /^Worked/ });
      expect(activities).toHaveLength(2);
      expect(activities[0].compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(answer.compareDocumentPosition(activities[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("replays tool outcomes in trace order and renders command trajectory steps", async () => {
    {
      const cliArgs = { name: "github", args: ["repo", "view"] };
      const mcpArgs = { url: "https://example.com/" };
      const traces = [`mcp_browser_navigate(${JSON.stringify(mcpArgs)})`, `run_cli_app(${JSON.stringify(cliArgs)})`];
      render(<ThreadMessages messages={[
        {
          id: "tools", role: "tool", kind: "trace", content: traces[1], traces, createdAt: 1,
          toolEvents: [
            { call_id: "cli", name: "run_cli_app", arguments: cliArgs, phase: "error" },
            { call_id: "page", name: "mcp_browser_navigate", arguments: mcpArgs, phase: "end" },
          ],
        },
        { id: "answer", role: "assistant", content: "Finished checking", latencyMs: 2_000, createdAt: 2 },
      ]} />);

      fireEvent.click(screen.getByRole("button", { name: "Worked 2s" }));
      const lines = within(screen.getByTestId("agent-activity-content")).getAllByTestId("activity-line");
      expect(lines.map((line) => line.textContent?.replace(/\s+/g, " ").trim())).toEqual([
        "Opened example.com Browser", "GitHub failed repo view",
      ]);
    }

    resetScenario();

    {
      const messages = projectThreadEvents([
        { event: "user_message", chat_id: "a", starts_turn: true, turn_id: "turn", text: "Inspect" },
        {
          event: "message",
          chat_id: "a",
          turn_id: "turn",
          kind: "progress",
          text: "Tools",
          tool_events: [
            { call_id: "read", name: "read_file", phase: "end", arguments: { path: "README.md" } },
            { call_id: "exec", name: "exec", phase: "end", arguments: { command: "pwd" } },
          ],
        },
        { event: "message", chat_id: "a", turn_id: "turn", text: "Done" },
      ]);
      render(<ThreadMessages messages={messages} />);
      fireEvent.click(await screen.findByRole("button", { name: /^Worked/ }));
      const content = within(screen.getByTestId("agent-activity-content"));
      expect(content.getByText("README.md")).toBeVisible();
      const command = content.getByText("pwd");
      expect(command.closest("[data-trajectory-command]")).toHaveTextContent(/^\$\s*pwd$/);
    }
  });

  it("renders multi-slice text and media-only answers outside the activity surface", () => {
    {
      const messages: UIMessage[] = [
        { id: "early", role: "assistant", content: "starting…", createdAt: 1 },
        { id: "t1", role: "tool", kind: "trace", content: "search()", traces: ["search()"], createdAt: 2 },
        { id: "late", role: "assistant", content: "final reply", createdAt: 3 },
      ];
      const units = buildDisplayUnits(messages);
      expect(units).toHaveLength(3);
      expect(units[0]).toMatchObject({ type: "message", message: { id: "early", content: "starting…" }, sourceMessageCount: 1 });
      expect(summarizeUnits(units)).toEqual(["early", "activity:t1", "late"]);
      expect(units[1].sourceMessageCount).toBe(1);
      expect(units[2]).toMatchObject({ type: "message", message: { id: "late", content: "final reply" }, sourceMessageCount: 1 });

      render(<ThreadMessages messages={messages} isStreaming={false} onForkFromMessage={vi.fn()} />);
      expect(assistantActionCounts(document)).toEqual({ copy: 2, fork: 1 });
      expect(screen.getByText("starting…").closest("[data-testid='agent-activity-content'], .activity-shell")).toBeNull();
      expect(screen.getByText("final reply").closest("[data-testid='agent-activity-content'], .activity-shell")).toBeNull();
    }

    resetScenario();

    {
      const messages: UIMessage[] = [
        { id: "early", role: "assistant", content: "generated the file", turnPhase: "answer", createdAt: 1 },
        { id: "t1", role: "tool", kind: "trace", content: "write_file()", traces: ["write_file()"], turnPhase: "activity", createdAt: 2 },
        {
          id: "attachment",
          role: "assistant",
          content: "",
          media: [{ kind: "file", url: "/api/media/result.csv", name: "result.csv" }],
          turnPhase: "answer",
          isStreaming: false,
          createdAt: 3,
        },
      ];
      const units = buildDisplayUnits(messages);
      expect(units).toHaveLength(3);
      expect(units[0]).toMatchObject({ type: "message", message: { id: "early", content: "generated the file" }, sourceMessageCount: 1 });
      expect(summarizeUnits(units)).toEqual(["early", "activity:t1", "attachment"]);
      expect(units[2]).toMatchObject({
        type: "message",
        message: { id: "attachment", content: "", media: [{ kind: "file", url: "/api/media/result.csv", name: "result.csv" }] },
        sourceMessageCount: 1,
      });

      render(<ThreadMessages messages={messages} isStreaming={false} />);
      const information = screen.getByRole("button", { name: "result.csv" });
      const download = screen.getByRole("link", { name: "Download result.csv" });
      expect(information).toBeVisible();
      expect(download).toHaveAttribute("href", "/api/media/result.csv");
      expect(download).toHaveAttribute("download", "result.csv");
      expect(download.closest("[data-testid='agent-activity-content'], .activity-shell")).toBeNull();
      const ownerRow = information.closest<HTMLElement>("[data-thread-display-unit]")!;
      expect(ownerRow).toContainElement(download);
      const activity = screen.getByRole("button", { name: "Worked" });
      expect(activity.compareDocumentPosition(ownerRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(within(sideActions(ownerRow)).queryByRole("button", { name: "Worked" })).not.toBeInTheDocument();
    }

    resetScenario();

    {
      const { container } = render(
        <ThreadMessages
          messages={[
            { id: "a1", role: "assistant", content: "part one", createdAt: 1 },
            { id: "a2", role: "assistant", content: "part two", createdAt: 2 },
          ]}
          isStreaming={false}
        />,
      );
      expect(assistantActionCounts(container).copy).toBe(1);
      expect(screen.getByText("part one")).toBeInTheDocument();
      expect(screen.getByText("part two")).toBeInTheDocument();
    }
  });

  it("activates one visual message block across turns, user rows, and ungrouped streaming messages", () => {
    {
      const { container } = render(
        <ThreadMessages
          messages={[
            { id: "user", role: "user", content: "prompt", createdAt: 500 },
            { id: "tool-a", role: "tool", kind: "trace", content: "first command", traces: ["first command"], createdAt: 1_000 },
            { id: "answer-a", role: "assistant", content: "first answer", createdAt: 2_000 },
            { id: "tool-b", role: "tool", kind: "trace", content: "second command", traces: ["second command"], createdAt: 3_000 },
            { id: "answer-b", role: "assistant", content: "second answer", createdAt: 4_000 },
          ]}
          isStreaming={false}
        />,
      );
      const activityA = container.querySelector<HTMLElement>('[data-thread-display-unit="activity-tool-a"]')!;
      const answerA = screen.getByText("first answer").closest<HTMLElement>("[data-thread-display-unit]")!;
      const activityB = container.querySelector<HTMLElement>('[data-thread-display-unit="activity-tool-b"]')!;
      const answerB = screen.getByText("second answer").closest<HTMLElement>("[data-thread-display-unit]")!;

      expect(activityA).not.toHaveAttribute("data-message-context-block");
      expect(activityB).not.toHaveAttribute("data-message-context-block");
      expect(answerA.dataset.messageContextBlock).toBeTruthy();
      expect(answerB.dataset.messageContextBlock).toBeTruthy();
      expect(answerA.dataset.messageContextBlock).not.toBe(answerB.dataset.messageContextBlock);
      expect(within(activityA).getByRole("button", { name: "Worked" })).toBeInTheDocument();
      expect(within(activityB).getByRole("button", { name: "Worked" })).toBeInTheDocument();
      expect(answerA).toHaveClass("message-context-hit-area", "relative");
      expect(answerB).toHaveClass("message-context-hit-area", "relative");

      fireEvent.pointerEnter(answerA, { pointerType: "mouse" });
      expect(answerA).toHaveAttribute("data-context-block-active", "true");
      expect(answerB).not.toHaveAttribute("data-context-block-active");

      fireEvent.pointerEnter(answerB, { pointerType: "mouse" });
      expect(answerA).not.toHaveAttribute("data-context-block-active");
      expect(answerB).toHaveAttribute("data-context-block-active", "true");

      const answerBCopy = within(sideActions(answerB)).getByRole("button", { name: "Copy" });
      fireEvent.pointerLeave(answerB, { pointerType: "mouse", relatedTarget: answerBCopy });
      expect(answerB).toHaveAttribute("data-context-block-active", "true");
      fireEvent.pointerLeave(answerB, { pointerType: "mouse" });
      expect(answerB).not.toHaveAttribute("data-context-block-active");

      fireEvent.focus(within(sideActions(answerA)).getByRole("button", { name: "Copy" }));
      expect(answerA).toHaveAttribute("data-context-block-active", "true");
      fireEvent.focus(answerBCopy);
      expect(answerA).not.toHaveAttribute("data-context-block-active");
      expect(answerB).toHaveAttribute("data-context-block-active", "true");
    }

    resetScenario();

    {
      render(
        <ThreadMessages
          messages={[
            { id: "user-a", role: "user", content: "first prompt", createdAt: 500 },
            { id: "answer-a", role: "assistant", content: "first answer", createdAt: 1_000 },
            { id: "user-b", role: "user", content: "second prompt", createdAt: 1_500 },
          ]}
          isStreaming={false}
        />,
      );
      const userA = screen.getByText("first prompt").closest<HTMLElement>("[data-thread-display-unit]")!;
      const answerA = screen.getByText("first answer").closest<HTMLElement>("[data-thread-display-unit]")!;
      const userB = screen.getByText("second prompt").closest<HTMLElement>("[data-thread-display-unit]")!;

      expect(userA.dataset.messageContextBlock).toBeTruthy();
      expect(userB.dataset.messageContextBlock).toBeTruthy();
      expect(userA.dataset.messageContextBlock).not.toBe(answerA.dataset.messageContextBlock);
      expect(userB.dataset.messageContextBlock).not.toBe(answerA.dataset.messageContextBlock);
      expect(sideActions(userA)).toHaveAttribute("data-side", "right");
      expect(sideActions(userB)).toHaveAttribute("data-side", "right");

      fireEvent.pointerEnter(userA, { pointerType: "mouse" });
      expect(userA).toHaveAttribute("data-context-block-active", "true");
      expect(answerA).not.toHaveAttribute("data-context-block-active");

      fireEvent.pointerEnter(answerA, { pointerType: "mouse" });
      expect(userA).not.toHaveAttribute("data-context-block-active");
      expect(answerA).toHaveAttribute("data-context-block-active", "true");

      fireEvent.pointerEnter(userB, { pointerType: "mouse" });
      expect(answerA).not.toHaveAttribute("data-context-block-active");
      expect(userB).toHaveAttribute("data-context-block-active", "true");

      const actions = within(sideActions(userA));
      expect(actions.queryByRole("button", { name: "New chat from here" })).not.toBeInTheDocument();
      fireEvent.focus(actions.getByRole("button", { name: "Copy" }));
      expect(userA).toHaveAttribute("data-context-block-active", "true");
      expect(userB).not.toHaveAttribute("data-context-block-active");
    }

    resetScenario();

    {
      render(
        <ThreadMessages
          messages={[
            { id: "user-a", role: "user", content: "first prompt", createdAt: 500 },
            { id: "tool-a", role: "tool", kind: "trace", content: "first command", traces: ["first command"], createdAt: 1_000 },
            { id: "answer-a", role: "assistant", content: "first answer", createdAt: 2_000 },
            { id: "user-b", role: "user", content: "current prompt", createdAt: 3_000 },
            { id: "answer-b", role: "assistant", content: "current answer", isStreaming: true, createdAt: 4_000 },
          ]}
          isStreaming
          activeTurnId={null}
        />,
      );
      const completedAnswer = screen.getByText("first answer").closest<HTMLElement>("[data-thread-display-unit]")!;
      const currentAnswer = screen.getByText("current answer").closest<HTMLElement>("[data-thread-display-unit]")!;

      fireEvent.pointerEnter(completedAnswer, { pointerType: "mouse" });
      expect(completedAnswer).toHaveAttribute("data-context-block-active", "true");

      fireEvent.pointerEnter(currentAnswer, { pointerType: "mouse" });
      expect(completedAnswer).not.toHaveAttribute("data-context-block-active");
    }
  });

  it("handles touch selection and focus blur transitions for message block controls", () => {
    {
      render(
        <ThreadMessages
          messages={[
            { id: "user-a", role: "user", content: "first prompt", createdAt: 500 },
            { id: "answer-a", role: "assistant", content: "first answer", createdAt: 1_000 },
            { id: "user-b", role: "user", content: "second prompt", createdAt: 1_500 },
            { id: "answer-b", role: "assistant", content: "second answer", createdAt: 2_000 },
          ]}
          isStreaming={false}
        />,
      );
      const answerA = screen.getByText("first answer").closest<HTMLElement>("[data-thread-display-unit]")!;
      const answerB = screen.getByText("second answer").closest<HTMLElement>("[data-thread-display-unit]")!;

      fireEvent.pointerDown(answerA, { pointerType: "touch" });
      fireEvent.pointerLeave(answerA, { pointerType: "touch" });
      expect(answerA).toHaveAttribute("data-context-block-active", "true");

      fireEvent.pointerDown(answerB, { pointerType: "touch" });
      expect(answerA).not.toHaveAttribute("data-context-block-active");
      expect(answerB).toHaveAttribute("data-context-block-active", "true");
    }

    resetScenario();

    for (const pointerType of ["mouse", "touch"] as const) {
      render(<ThreadMessages messages={[
        { id: "user", role: "user", content: "prompt", createdAt: 1 },
        { id: "answer", role: "assistant", content: "answer", createdAt: 2 },
      ]} />);
      const user = screen.getByText("prompt").closest<HTMLElement>("[data-thread-display-unit]")!;
      const answer = screen.getByText("answer").closest<HTMLElement>("[data-thread-display-unit]")!;
      const copy = within(sideActions(user)).getByRole("button", { name: "Copy" });
      fireEvent.focus(copy);
      if (pointerType === "mouse") fireEvent.pointerEnter(answer, { pointerType });
      fireEvent.pointerDown(answer, { pointerType });
      fireEvent.blur(copy, { relatedTarget: document.body });

      expect(answer, `pointerType=${pointerType}`).toHaveAttribute("data-context-block-active", "true");
      expect(user, `pointerType=${pointerType}`).not.toHaveAttribute("data-context-block-active");
      resetScenario();
    }

    {
      render(<ThreadMessages messages={[
        { id: "answer", role: "assistant", content: "answer", createdAt: 2 },
      ]} />);
      const answer = screen.getByText("answer").closest<HTMLElement>("[data-thread-display-unit]")!;
      const copy = within(sideActions(answer)).getByRole("button", { name: "Copy" });
      fireEvent.focus(copy);
      expect(answer).toHaveAttribute("data-context-block-active", "true");
      fireEvent.blur(copy, { relatedTarget: document.body });
      expect(answer).not.toHaveAttribute("data-context-block-active");
    }
  });

  it("shows custom automation provenance icons alongside message timestamps", () => {
    for (const [kind, icon] of [
      ["cron", "scheduled-automation"],
      ["local_trigger", "trigger"],
      ["trigger", "trigger"],
    ] as const) {
      render(<ThreadMessages messages={[
        {
          id: "answer",
          role: "assistant",
          content: "automated answer",
          createdAt: 2,
          source: { kind, label: "Review schedule" },
        },
      ]} />);
      const answer = screen.getByText("automated answer").closest<HTMLElement>("[data-thread-display-unit]")!;
      const side = within(sideActions(answer));
      const time = side.getByRole("time");
      expect(time, `kind=${kind}`).toHaveAttribute("datetime", new Date(2).toISOString());
      const indicator = time.nextElementSibling!;
      expect(indicator, `kind=${kind}`).toHaveAttribute("data-automation-trigger");
      expect(indicator, `kind=${kind}`).toHaveAccessibleName("Review schedule");
      expect(indicator, `kind=${kind}`).toHaveTextContent("");
      expect(indicator.querySelector(`svg[data-icon="${icon}"]`), `kind=${kind}`).toBeInTheDocument();
      resetScenario();
    }
  });

  it("allows copying finished replies but waits for turn end to offer a fork", () => {
    {
      const activeTurnId = "turn-2";
      const messages: UIMessage[] = [
        { id: "u1", role: "user", content: "old question", turnId: "turn-1", createdAt: 1 },
        { id: "a1", role: "assistant", content: "old answer", turnId: "turn-1", createdAt: 2 },
        { id: "u2", role: "user", content: "new question", turnId: activeTurnId, createdAt: 3 },
        { id: "a2", role: "assistant", content: "first answer slice", turnId: activeTurnId, createdAt: 4 },
        { id: "t2", role: "tool", kind: "trace", content: "search()", traces: ["search()"], turnId: activeTurnId, createdAt: 5 },
        { id: "a3", role: "assistant", content: "second answer slice", turnId: activeTurnId, createdAt: 6 },
      ];
      const props = { messages, onForkFromMessage: vi.fn() };
      const streaming = [...messages.slice(0, -1), { ...messages.at(-1)!, isStreaming: true }];
      const { container, rerender } = render(
        <ThreadMessages {...props} messages={streaming} isStreaming activeTurnId={activeTurnId} />,
      );
      const firstAnswer = screen.getByText("first answer slice").closest<HTMLElement>("[data-thread-display-unit]")!;
      const finalAnswer = screen.getByText("second answer slice").closest<HTMLElement>("[data-thread-display-unit]")!;
      expect(within(firstAnswer).getByRole("button", { name: "Copy" })).toBeInTheDocument();
      expect(finalAnswer.querySelector("[data-message-side-actions]")).not.toBeInTheDocument();
      expect(assistantActionCounts(container)).toEqual({ copy: 2, fork: 1 });

      rerender(<ThreadMessages {...props} isStreaming activeTurnId={activeTurnId} />);
      expect(assistantActionCounts(container)).toEqual({ copy: 3, fork: 1 });

      rerender(<ThreadMessages {...props} isStreaming={false} activeTurnId={null} />);
      expect(assistantActionCounts(container)).toEqual({ copy: 3, fork: 2 });
    }

    resetScenario();

    {
      const activeTurnId = "turn-active";
      const { container } = render(
        <ThreadMessages
          messages={[
            { id: "old-user", role: "user", content: "old question", turnId: "turn-old", createdAt: 1 },
            { id: "old", role: "assistant", content: "old answer", turnId: "turn-old", createdAt: 2 },
            { id: "active-user", role: "user", content: "new question", turnId: activeTurnId, createdAt: 3 },
            { id: "live", role: "assistant", content: "live slice", isStreaming: true, createdAt: 4 },
            { id: "guide", role: "user", content: "focus", turnId: "turn-guide", createdAt: 5 },
            { id: "failed", role: "user", content: "retry", turnId: "turn-failed", deliveryStatus: "failed", createdAt: 6 },
          ]}
          isStreaming
          activeTurnId={activeTurnId}
          onForkFromMessage={vi.fn()}
        />,
      );
      expect(assistantActionCounts(container)).toEqual({ copy: 1, fork: 1 });
    }

    resetScenario();

    {
      const { container } = render(
        <ThreadMessages
          messages={[
            { id: "old", role: "assistant", content: "old answer", turnId: "turn-old", createdAt: 1 },
            { id: "automation", role: "assistant", content: "automation result", turnId: "turn-automation", createdAt: 2 },
          ]}
          isStreaming
          activeTurnId="turn-automation"
          onForkFromMessage={vi.fn()}
        />,
      );
      expect(assistantActionCounts(container)).toEqual({ copy: 2, fork: 0 });
    }

    resetScenario();

    {
      const { container } = render(
        <ThreadMessages
          messages={[
            { id: "user", role: "user", content: "question", createdAt: 1 },
            { id: "live", role: "assistant", content: "live slice", isStreaming: true, createdAt: 2 },
          ]}
          isStreaming
          activeTurnId="turn-active"
          onForkFromMessage={vi.fn()}
        />,
      );
      expect(assistantActionCounts(container)).toEqual({ copy: 0, fork: 0 });
    }

    resetScenario();

    {
      const { container } = render(
        <ThreadMessages
          messages={[
            { id: "old-user", role: "user", content: "old question", turnId: "old", createdAt: 1 },
            { id: "old", role: "assistant", content: "old answer", turnId: "old", createdAt: 2 },
            { id: "new-user", role: "user", content: "new question", turnId: "new", createdAt: 3 },
            { id: "live", role: "assistant", content: "live slice", turnId: "new", isStreaming: true, createdAt: 4 },
          ]}
          isStreaming
          activeTurnId={null}
          onForkFromMessage={vi.fn()}
        />,
      );
      expect(assistantActionCounts(container)).toEqual({ copy: 1, fork: 1 });
    }
  });

  it("places fork boundary dividers accurately across history, empty frames, hidden creates, and compaction replacements", () => {
    {
      const { container } = render(
        <ThreadMessages
          messages={[
            { id: "u1", role: "user", content: "original", createdAt: 1 },
            { id: "a1", role: "assistant", content: "first answer", createdAt: 2 },
            { id: "t1", role: "tool", kind: "trace", content: "search()", traces: ["search()"], createdAt: 3 },
            { id: "a2", role: "assistant", content: "second answer", createdAt: 4 },
            { id: "u2", role: "user", content: "branch prompt", createdAt: 5 },
          ]}
          forkBoundaryMessageCount={4}
        />,
      );
      const rows = Array.from(container.firstElementChild?.children ?? []);
      const dividerIndex = rows.findIndex((row) => row.textContent?.includes("Forked from history"));
      const branchPromptIndex = rows.findIndex((row) => row.textContent?.includes("branch prompt"));
      expect(dividerIndex).toBeGreaterThan(0);
      expect(dividerIndex).toBe(branchPromptIndex - 1);
    }

    resetScenario();

    {
      render(<ThreadMessages messages={[
        { id: "empty", role: "assistant", content: "", isStreaming: true, turnId: "original", createdAt: 1 },
        { id: "branch", role: "user", content: "branch prompt", turnId: "branch", createdAt: 2 },
        { id: "answer", role: "assistant", content: "branch answer", turnId: "branch", createdAt: 3 },
      ]} forkBoundaryMessageCount={1} />);
      const divider = screen.getByText("Forked from history");
      expect(divider.compareDocumentPosition(screen.getByText("branch prompt")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    resetScenario();

    {
      render(<ThreadMessages messages={[
        { id: "original", role: "user", content: "original", createdAt: 1 },
        {
          id: "read",
          role: "tool",
          kind: "trace",
          content: 'read_file({"path":"notes.md"})',
          traces: ['read_file({"path":"notes.md"})'],
          createdAt: 2,
          toolEvents: [{ call_id: "call-1", name: "read_file", phase: "end", arguments: { path: "notes.md" } }],
        },
        { id: "branch", role: "user", content: "branch prompt", createdAt: 3 },
      ]} forkBoundaryMessageCount={2} />);
      const divider = screen.getByText("Forked from history");
      expect(divider.compareDocumentPosition(screen.getByText("branch prompt")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    resetScenario();

    {
      const messages: UIMessage[] = [
        {
          id: "old",
          role: "assistant",
          content: "",
          kind: "compaction",
          createdAt: 1,
          compaction: { id: "old", reason: "manual", phase: "succeeded" },
        },
        { id: "user", role: "user", content: "continue", createdAt: 2 },
      ];
      const { rerender } = render(<ThreadMessages messages={messages} forkBoundaryMessageCount={1} />);
      expect(screen.getByText("Manual compaction complete")).toBeVisible();

      rerender(<ThreadMessages forkBoundaryMessageCount={1} messages={[
        ...messages,
        {
          id: "new",
          role: "assistant",
          content: "",
          kind: "compaction",
          createdAt: 3,
          compaction: { id: "new", reason: "idle", phase: "started" },
        },
      ]} />);
      expect(screen.queryByText("Manual compaction complete")).not.toBeInTheDocument();
      const prompt = screen.getByText("continue");
      expect(screen.getByText("Forked from history").compareDocumentPosition(prompt)
        & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(prompt.compareDocumentPosition(screen.getByText("Automatically compacting context after inactivity"))
        & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("computes assistant fork flags and indices excluding failed messages and compaction notices", () => {
    {
      const onForkFromMessage = vi.fn();
      render(
        <ThreadMessages
          messages={[
            { id: "u1", role: "user", content: "one", createdAt: 1 },
            { id: "a1", role: "assistant", content: "answer one", createdAt: 2 },
            { id: "u-failed", role: "user", content: "not persisted", deliveryStatus: "failed", createdAt: 3 },
            { id: "u2", role: "user", content: "two", createdAt: 4 },
            { id: "a2", role: "assistant", content: "answer two", createdAt: 5 },
          ]}
          isStreaming={false}
          onForkFromMessage={onForkFromMessage}
        />,
      );
      const answerRow = screen.getByText("answer two").closest<HTMLElement>("[data-thread-display-unit]")!;
      fireEvent.click(within(sideActions(answerRow)).getByRole("button", { name: "New chat from here" }));
      expect(onForkFromMessage).toHaveBeenCalledWith(2);
    }

    resetScenario();

    {
      const units = buildDisplayUnits([
        { id: "u1", role: "user", content: "one", createdAt: 1 },
        { id: "a1", role: "assistant", content: "draft", createdAt: 2 },
        { id: "t1", role: "tool", kind: "trace", content: "tool()", traces: ["tool()"], createdAt: 3 },
        { id: "a2", role: "assistant", content: "final", createdAt: 4 },
        { id: "u2", role: "user", content: "two", createdAt: 5 },
        { id: "a3", role: "assistant", content: "next", createdAt: 6 },
      ]);
      const flags = assistantForkFlags(units);
      const assistantFlags = units
        .map((unit, index) =>
          unit.type === "message" && unit.message.role === "assistant"
            ? [unit.message.id, flags[index]]
            : null,
        )
        .filter(Boolean);
      expect(assistantFlags).toEqual([
        ["a1", false],
        ["a2", true],
        ["a3", true],
      ]);
    }

    {
      const units = buildDisplayUnits([
        { id: "u1", role: "user", content: "one", createdAt: 1 },
        { id: "a1", role: "assistant", content: "answer", createdAt: 2 },
        {
          id: "compaction-1",
          role: "assistant",
          content: "",
          kind: "compaction",
          createdAt: 3,
          compaction: { id: "compact-1", phase: "succeeded" },
        },
        { id: "stopped", role: "system", kind: "turn_stopped", content: "", createdAt: 4 },
      ]);
      const flags = assistantForkFlags(units);
      expect(units.map((unit, index) => [
        unit.type === "message" ? unit.message.id : "activity",
        flags[index],
      ])).toEqual([
        ["u1", true],
        ["a1", true],
        ["compaction-1", false],
        ["stopped", false],
      ]);
    }
  });

  it("toggles data-context-block-active on hover without re-rendering ThreadMessages", () => {
    const onRender = vi.fn();
    render(
      <Profiler id="thread-messages-hover" onRender={onRender}>
        <ThreadMessages
          messages={[
            { id: "u1", role: "user", content: "first prompt", createdAt: 100 },
            { id: "a1", role: "assistant", content: "first answer", createdAt: 200 },
            { id: "u2", role: "user", content: "second prompt", createdAt: 250 },
            { id: "a2", role: "assistant", content: "second answer", createdAt: 300 },
          ]}
          isStreaming={false}
        />
      </Profiler>,
    );

    const row1 = screen.getByText("first answer").closest<HTMLElement>("[data-thread-display-unit]")!;
    const row2 = screen.getByText("second answer").closest<HTMLElement>("[data-thread-display-unit]")!;
    const initialRenders = onRender.mock.calls.length;

    fireEvent.pointerEnter(row1, { pointerType: "mouse" });
    expect(row1).toHaveAttribute("data-context-block-active", "true");
    expect(row2).not.toHaveAttribute("data-context-block-active");

    fireEvent.pointerEnter(row2, { pointerType: "mouse" });
    expect(row1).not.toHaveAttribute("data-context-block-active");
    expect(row2).toHaveAttribute("data-context-block-active", "true");

    fireEvent.pointerLeave(row2, { pointerType: "mouse" });
    expect(row2).not.toHaveAttribute("data-context-block-active");

    expect(onRender).toHaveBeenCalledTimes(initialRenders);
  });

  it("copies full selection without clearing it and notifies honestly when quoting selections over 4,000 characters", async () => {
    await preloadMarkdownText();
    const longContent = `${"x".repeat(MAX_QUOTED_CONTEXT_CHARS)}\u00a0${"x".repeat(249)}`;
    const onQuoteSelection = vi.fn();
    const copySpy = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(true);

    render(
      <ToastProvider>
        <ThreadMessages
          messages={[{
            id: "a-long",
            role: "assistant",
            content: longContent,
            createdAt: 1,
          }]}
          isStreaming={false}
          onQuoteSelection={onQuoteSelection}
        />
      </ToastProvider>,
    );

    const paragraph = await screen.findByText(longContent, { selector: "p", normalizer: text => text });
    const textNode = paragraph.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, longContent.length);
    vi.spyOn(range, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 100, y: 100, width: 200, height: 24 }),
    );
    const removeAllRanges = vi.fn();
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => range,
      toString: () => longContent,
      removeAllRanges,
    } as unknown as Selection);

    document.dispatchEvent(new Event("selectionchange"));
    const copyButton = await screen.findByRole("button", { name: "Copy selection" });
    fireEvent.click(copyButton);

    await waitFor(() => expect(copySpy).toHaveBeenCalledWith(longContent));
    await waitFor(() => expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument());
    expect(removeAllRanges).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Ask about selection" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Ask about selection" }));
    expect(onQuoteSelection).toHaveBeenCalledWith(
      `${"x".repeat(MAX_QUOTED_CONTEXT_CHARS)}…`,
      { unit: "a-long", start: 0, end: MAX_QUOTED_CONTEXT_CHARS },
      true,
    );
    expect(await screen.findByRole("status")).toHaveTextContent(/4,000/);
    expect(removeAllRanges).toHaveBeenCalled();
  });

  it("renders selection ink across paragraphs, headings, lists, and retains prose ink when crossing into code blocks", () => {
    const root = document.createElement("div");
    root.setAttribute("data-assistant-selectable", "true");
    root.innerHTML = [
      "<p>Intro paragraph</p>",
      "<h2>Section heading</h2>",
      "<ul><li>First item</li><li>Second item</li></ul>",
      "<pre><code>const answer = 42;</code></pre>",
    ].join("");
    document.body.appendChild(root);
    const rectsSpy = vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(
      [DOMRect.fromRect({ x: 0, y: 0, width: 80, height: 18 })] as unknown as DOMRectList,
    );
    try {
      const p = root.querySelector("p")!;
      const h2 = root.querySelector("h2")!;
      const items = root.querySelectorAll("li");
      const code = root.querySelector("pre code")!;

      const proseRange = document.createRange();
      proseRange.setStart(p.firstChild!, 0);
      proseRange.setEnd(items[1].firstChild!, 6);
      const proseLayers = selectionInk(proseRange, "selection");
      expect(proseLayers?.map((layer) => layer.block)).toEqual([p, h2, items[0], items[1]]);

      const mixedRange = document.createRange();
      mixedRange.setStart(p.firstChild!, 0);
      mixedRange.setEnd(code.firstChild!, 5);
      const mixedSelectionLayers = selectionInk(mixedRange, "selection");
      expect(mixedSelectionLayers?.map((layer) => layer.block)).toEqual([p, h2, items[0], items[1]]);
      expect(selectionInk(mixedRange, "quote")).toBeNull();

      const elementBoundaryRange = document.createRange();
      elementBoundaryRange.setStart(root, 1);
      elementBoundaryRange.setEnd(root, 3);
      expect(selectionInk(elementBoundaryRange, "selection")?.map((layer) => layer.block)).toEqual([h2, items[0], items[1]]);
    } finally {
      rectsSpy.mockRestore();
      root.remove();
    }
  });

  it("keeps streamed markdown wrap class stable on completion and avoids unmounting a header on file-edit-only turns", async () => {
    await preloadMarkdownText();
    localStorage.setItem(
      "nanobot-webui.settings-preferences",
      JSON.stringify({ fileEditDisplayMode: "collapsed_diff" }),
    );
    const fileEdit: UIMessage = {
      id: "t-file-only-live",
      role: "tool",
      kind: "trace",
      content: "edit_file()",
      traces: ["edit_file()"],
      fileEdits: [{
        call_id: "call-live-edit",
        tool: "edit_file",
        path: "src/stream.ts",
        phase: "end",
        added: 3,
        deleted: 1,
        status: "done",
      }],
      turnId: "turn-stable",
      turnPhase: "activity",
      turnSeq: 1,
      createdAt: 1,
    };
    const answer: UIMessage = {
      id: "a-stable",
      role: "assistant",
      content: "A streamed paragraph that must not rewrap when finished.",
      isStreaming: true,
      turnId: "turn-stable",
      turnPhase: "answer",
      turnSeq: 2,
      createdAt: 2,
    };

    const { container, rerender } = render(
      <ThreadMessages messages={[fileEdit, answer]} isStreaming activeTurnId="turn-stable" />,
    );
    await waitFor(() => expect(container.querySelector(".markdown-content")).not.toBeNull());
    expect(container.querySelector("button[data-thread-disclosure]")).toBeNull();
    expect(screen.getByTestId("activity-file-reference")).toHaveTextContent("src/stream.ts");
    const markdown = container.querySelector(".markdown-content")!;
    expect(markdown).toHaveClass("markdown-streamed");

    rerender(
      <ThreadMessages
        messages={[fileEdit, { ...answer, isStreaming: false }]}
        isStreaming={false}
        activeTurnId={null}
      />,
    );
    expect(container.querySelector("button[data-thread-disclosure]")).toBeNull();
    expect(container.querySelector(".markdown-content")).toBe(markdown);
    expect(markdown).toHaveClass("markdown-streamed");
    expect(markdown).not.toHaveClass("markdown-streaming");

    resetScenario();
    const staticView = render(
      <ThreadMessages
        messages={[{ id: "a-static", role: "assistant", content: "Historical prose.", createdAt: 1 }]}
        isStreaming={false}
      />,
    );
    await waitFor(() => expect(staticView.container.querySelector(".markdown-content")).not.toBeNull());
    expect(staticView.container.querySelector(".markdown-content")).not.toHaveClass("markdown-streamed");
  });
});
