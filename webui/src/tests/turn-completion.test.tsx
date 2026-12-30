import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi, beforeAll, beforeEach } from "vitest";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { useNanobotStream } from "@/hooks/useNanobotStream";
import { NanobotClient } from "@/lib/nanobot-client";
import type { InboundEvent, UIMessage } from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";
import { MotionGlobalConfig } from "motion/react";
import { parseMarkdownIntoBlocks } from "streamdown";
import { MarkdownText, preloadMarkdownText } from "@/components/MarkdownText";
import { MessageBubble } from "@/components/MessageBubble";
import { DEFAULT_LOCAL_PREFS, writeLocalPreferences } from "@/lib/local-preferences";
import { parseMathAwareMarkdownBlocks } from "@/lib/markdown-streaming-blocks";
import { hasActiveStreamingFrames } from "@/lib/streaming-frame-loop";
import { createPaceState, splitRevealUnits, stabilizeStreamingMarkdown, stepPaceState, STREAM_REVEAL_DEFAULTS } from "@/lib/streaming-reveal";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { PromptNavigator } from "@/components/thread/PromptNavigator";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { mockBrowserFocus } from "./browser-focus";

describe("turn-completion", () => {
  class TestSocket {
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    send() {}
    close() { this.readyState = 3; }
    open() { this.readyState = 1; this.onopen?.(); }
    receive(event: InboundEvent) {
      this.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
    }
  }

  const EMPTY_MESSAGES: UIMessage[] = [];
  const CHAT_ID = "completed-turn";
  const TURN_ID = "turn-1";

  function setup() {
    const socket = new TestSocket();
    const client = new NanobotClient({
      url: "ws://test", reconnect: false,
      socketFactory: () => socket as unknown as WebSocket,
    });
    client.connect();
    socket.open();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ClientProvider client={client} token="test">{children}</ClientProvider>
    );
    const running: InboundEvent = {
      event: "goal_status", chat_id: CHAT_ID, turn_id: TURN_ID,
      status: "running", started_at: 1_700_000_000,
    };
    return { socket, client, wrapper, running };
  }

  describe("completed turn event ordering", () => {
    afterEach(cleanup);

    it("handles stale pending history, optimistic activity clocks, canonical owner restore, and steering-settled guesses", () => {
      {
        const { socket, client, wrapper, running } = setup();
        const staleHistory: UIMessage[] = [{
          id: "persisted-user", role: "user", content: "original request", turnId: TURN_ID, createdAt: 0,
        }];
        const { result, rerender, unmount } = renderHook(
          ({ pending, history, active }: { pending: boolean; history: UIMessage[]; active: string | null }) =>
            useNanobotStream(CHAT_ID, history, pending, undefined, undefined, [], undefined, active),
          { wrapper, initialProps: { pending: false, history: EMPTY_MESSAGES, active: null as string | null } },
        );
        act(() => {
          socket.receive(running);
          socket.receive({ event: "stream_end", chat_id: CHAT_ID, turn_id: TURN_ID, text: "done" });
          socket.receive({ event: "turn_end", chat_id: CHAT_ID, turn_id: TURN_ID });
        });
        expect(result.current.isStreaming).toBe(false);
        rerender({ pending: true, history: staleHistory, active: TURN_ID });
        expect(result.current.isStreaming).toBe(false);
        expect(client.hasUnsettledRun(CHAT_ID)).toBe(false);
        act(() => socket.receive({
          ...running, turn_id: "next-turn", started_at: 1_700_000_100,
        }));
        rerender({ pending: false, history: staleHistory, active: null });
        expect(result.current.isStreaming).toBe(true);
        expect(client.getRunTurnId(CHAT_ID)).toBe("next-turn");
        unmount();
        client.close();
        cleanup();
      }

      {
        const { socket, client, wrapper } = setup();
        const status = vi.fn();
        client.onRunStatus(status);
        const { result, unmount } = renderHook(
          () => useNanobotStream(CHAT_ID, EMPTY_MESSAGES), { wrapper },
        );
        act(() => { result.current.send("new request"); });
        expect(result.current.isStreaming).toBe(true);
        expect(result.current.runStartedAt).toBeNull();
        expect(status).toHaveBeenLastCalledWith(CHAT_ID,
          expect.objectContaining({ active: true, startedAt: null }));
        const turnId = client.getRunTurnId(CHAT_ID)!;
        act(() => socket.receive({
          event: "turn_end", chat_id: CHAT_ID, turn_id: turnId,
        }));
        expect(result.current.isStreaming).toBe(false);
        expect(status).toHaveBeenLastCalledWith(CHAT_ID,
          expect.objectContaining({ active: false, startedAt: null }));
        unmount();
        client.close();
        cleanup();
      }

      {
        const { socket, client, wrapper } = setup();
        const initial: UIMessage[] = [{
          id: "steering", role: "user", content: "additional guidance", turnId: "input-2", createdAt: Date.now(),
        }];
        const { result, unmount } = renderHook(
          () => useNanobotStream(CHAT_ID, initial, true, undefined, undefined, [], undefined, TURN_ID), { wrapper },
        );
        expect(result.current.isStreaming).toBe(true);
        expect(client.getRunTurnId(CHAT_ID)).toBe(TURN_ID);
        act(() => socket.receive({ event: "turn_end", chat_id: CHAT_ID, turn_id: TURN_ID }));
        expect(result.current.isStreaming).toBe(false);
        expect(client.hasUnsettledRun(CHAT_ID)).toBe(false);
        unmount();
        client.close();
        cleanup();
      }

      {
        const { socket, client, wrapper, running } = setup();
        const { result, unmount } = renderHook(
          () => useNanobotStream(CHAT_ID, EMPTY_MESSAGES), { wrapper },
        );
        act(() => {
          socket.receive(running);
          socket.receive({ event: "turn_end", chat_id: CHAT_ID, turn_id: TURN_ID });
        });
        act(() => result.current.send("additional context"));
        const inputTurnId = client.getRunTurnId(CHAT_ID)!;
        expect(result.current.isStreaming).toBe(true);
        act(() => socket.receive({
          event: "message_accepted", chat_id: CHAT_ID, turn_id: inputTurnId,
          active_turn_id: TURN_ID, starts_turn: false, started_at: 1_700_000_000,
        }));
        expect(result.current.isStreaming).toBe(false);
        expect(client.hasUnsettledRun(CHAT_ID)).toBe(false);
        expect(result.current.messages.find((message) => message.content === "additional context"))
          .toMatchObject({ deliveryStatus: "accepted" });
        unmount();
        client.close();
        cleanup();
      }
    });

    it("keeps a stop pending across navigation until the run ends or the connection closes", () => {
      const { socket, client, wrapper, running } = setup();
      const send = vi.spyOn(client, "sendMessage");
      const { result, rerender, unmount } = renderHook((chat) => useNanobotStream(chat, EMPTY_MESSAGES), {
        wrapper, initialProps: CHAT_ID,
      });
      act(() => socket.receive(running));
      act(() => result.current.stop());
      rerender("other");
      expect(result.current.stopPending).toBe(false);
      rerender(CHAT_ID);
      expect(result.current.stopPending).toBe(true);
      act(() => result.current.stop());
      expect(send).toHaveBeenCalledTimes(1);
      act(() => client.close());
      expect(result.current.stopPending).toBe(false);
      expect(result.current.isStreaming).toBe(true);
      unmount();
    });

    it("keeps all terminal completion kinds durable despite late lifecycle and ownership frames", () => {
      for (const terminal of ["turn_end", "idle", "stop", "snapshot"] as const) {
        const { socket, client, wrapper, running } = setup();
        const { result, unmount } = renderHook(
          () => useNanobotStream(CHAT_ID, EMPTY_MESSAGES), { wrapper },
        );
        act(() => socket.receive(running));
        if (terminal === "stop") {
          act(() => result.current.stop());
          expect(result.current.stopPending, `stopPending ${terminal}`).toBe(true);
          expect(result.current.isStreaming).toBe(true);
          expect(client.getRunTurnId(CHAT_ID)).toBe(TURN_ID);
        }
        act(() => {
          if (terminal === "stop") {
            socket.receive({ event: "turn_end", chat_id: CHAT_ID, turn_id: TURN_ID, outcome: "cancelled" });
          } else if (terminal === "snapshot") {
            client.reconcileCanonicalCompletion(CHAT_ID, client.getRunGeneration(CHAT_ID), [TURN_ID]);
          } else {
            socket.receive(terminal === "idle"
              ? { event: "goal_status", chat_id: CHAT_ID, turn_id: TURN_ID, status: "idle" }
              : { event: "turn_end", chat_id: CHAT_ID, turn_id: TURN_ID });
          }
        });
        if (terminal === "stop") expect(result.current.stopPending).toBe(false);
        expect(result.current.isStreaming, `terminal ${terminal}`).toBe(false);

        act(() => {
          socket.receive(running);
          socket.receive({
            event: "user_message", chat_id: CHAT_ID, turn_id: TURN_ID,
            text: "late original task", starts_turn: true,
          });
          socket.receive({
            event: "user_message", chat_id: CHAT_ID, turn_id: "input-2",
            text: "additional context", starts_turn: false,
            active_turn_id: TURN_ID, started_at: 1_700_000_000,
          });
          socket.receive({
            event: "message_accepted", chat_id: CHAT_ID, turn_id: "input-2",
            starts_turn: false, active_turn_id: TURN_ID, started_at: 1_700_000_000,
          });
          socket.receive({ event: "stream_end", chat_id: CHAT_ID, turn_id: TURN_ID, text: "late" });
        });
        expect(result.current.isStreaming, `after late frames ${terminal}`).toBe(false);
        expect(result.current.runStartedAt).toBeNull();
        expect(client.getRunState(CHAT_ID).startedAt).toBeNull();
        expect(client.hasUnsettledRun(CHAT_ID)).toBe(false);
        expect(result.current.messages.some((message) => message.content === "additional context")).toBe(true);

        act(() => socket.receive({
          event: "goal_status", chat_id: CHAT_ID, turn_id: "turn-3",
          status: "running", started_at: 1_700_000_100,
        }));
        act(() => {
          socket.receive(running);
          socket.receive({
            event: "message_accepted", chat_id: CHAT_ID, turn_id: "input-2",
            starts_turn: false, active_turn_id: TURN_ID, started_at: 1_700_000_000,
          });
        });
        expect(result.current.isStreaming, `next turn ${terminal}`).toBe(true);
        expect(client.getRunTurnId(CHAT_ID)).toBe("turn-3");
        expect(result.current.runStartedAt).toBe(1_700_000_100);
        unmount();
        client.close();
        cleanup();
      }
    });

    it("preserves final answers arriving after idle and sends queued composer guidance once when completion is batched", () => {
      {
        const { socket, client, wrapper, running } = setup();
        const onTurnEnd = vi.fn();
        const { result, unmount } = renderHook(
          () => useNanobotStream(CHAT_ID, EMPTY_MESSAGES, false, onTurnEnd), { wrapper },
        );
        act(() => {
          socket.receive(running);
          socket.receive({ event: "goal_status", chat_id: CHAT_ID, turn_id: TURN_ID, status: "idle" });
          socket.receive({ event: "message", chat_id: CHAT_ID, turn_id: TURN_ID, text: "final answer" });
          socket.receive({ event: "turn_end", chat_id: CHAT_ID, turn_id: TURN_ID, latency_ms: 42 });
        });
        expect(result.current.isStreaming).toBe(false);
        expect(result.current.messages.find((message) => message.content === "final answer"))
          .toMatchObject({ latencyMs: 42 });
        expect(onTurnEnd).toHaveBeenCalledOnce();
        unmount();
        client.close();
        cleanup();
      }

      {
        const { socket, client, running } = setup();
        const onSend = vi.fn();
        function Composer() {
          const stream = useNanobotStream(CHAT_ID, EMPTY_MESSAGES);
          return (
            <ThreadComposer
              onSend={onSend}
              onStop={stream.stop}
              isStreaming={stream.isStreaming || stream.runStartedAt !== null}
            />
          );
        }
        const { unmount } = render(
          <ClientProvider client={client} token="test"><Composer /></ClientProvider>,
        );
        act(() => socket.receive(running));
        const input = screen.getByLabelText("Message input");
        fireEvent.change(input, { target: { value: "follow-up" } });
        fireEvent.keyDown(input, { key: "Enter" });
        expect(onSend).not.toHaveBeenCalled();
        act(() => {
          socket.receive({ event: "turn_end", chat_id: CHAT_ID, turn_id: TURN_ID });
          socket.receive({ event: "goal_status", chat_id: CHAT_ID, turn_id: TURN_ID, status: "idle" });
          socket.receive({
            event: "user_message", chat_id: CHAT_ID, turn_id: TURN_ID, text: "original task",
            starts_turn: true, active_turn_id: TURN_ID, started_at: 1_700_000_000,
          });
        });
        expect(onSend).toHaveBeenCalledOnce();
        expect(onSend).toHaveBeenCalledWith("follow-up");
        expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
        act(() => socket.receive({ event: "turn_end", chat_id: CHAT_ID, turn_id: TURN_ID }));
        expect(onSend).toHaveBeenCalledOnce();
        unmount();
        client.close();
        cleanup();
      }
    });
  });
});

describe("streaming-reveal", () => {
  describe("streaming reveal algorithms", () => {
    it("splits letter, word (with CJK closing punctuation), and phrase units accurately", () => {
      const letters = splitRevealUnits("Hi你好", "letter").map((u) => u.text);
      expect(letters).toEqual(["H", "i", "你", "好"]);

      const words = splitRevealUnits("Hello world! 你好，世界。", "word").map((u) => u.text);
      expect(words).toEqual(["Hello ", "world! ", "你", "好，", "世", "界。"]);

      const phrases = splitRevealUnits(
        "Value is 3.14 and 1,000 in a.b, visit https://example.com. Next tail",
        "phrase",
      );
      expect(phrases.map((p) => [p.text, p.complete])).toEqual([
        ["Value is 3.14 and 1,000 in a.b, ", true],
        ["visit https://example.com. ", true],
        ["Next tail", false],
      ]);

      const cjkPhrases = splitRevealUnits("春风拂面，花开满园。未完待续", "phrase");
      expect(cjkPhrases.map((p) => [p.text, p.complete])).toEqual([
        ["春风拂面，", true],
        ["花开满园。", true],
        ["未完待续", false],
      ]);
    });

    it("paces uneven bursts smoothly and finishes remaining backlog within ~0.3 s on stream end", () => {
      const source = "The quick brown fox jumps over the lazy dog and keeps running through the forest.";
      const state = createPaceState(0, STREAM_REVEAL_DEFAULTS.speedCps);

      const first = stepPaceState(state, source, true, "word", 0.016);
      expect(first.revealed).toBeLessThan(source.length);
      expect(first.settled).toBe(false);

      for (let i = 0; i < 10; i += 1) {
        stepPaceState(state, source, true, "word", 0.016);
      }
      const midRevealed = state.revealed;
      expect(midRevealed).toBeGreaterThan(first.revealed);
      expect(midRevealed).toBeLessThan(source.length);

      let elapsed = 0;
      let settled = false;
      while (elapsed < 0.4 && !settled) {
        elapsed += 0.016;
        settled = stepPaceState(state, source, false, "word", 0.016).settled;
      }
      expect(settled).toBe(true);
      expect(state.revealed).toBe(source.length);
      expect(elapsed).toBeLessThanOrEqual(0.36);
    });

    it("holds incomplete phrases while streaming until punctuation arrives", () => {
      const state = createPaceState(0, 110);
      const partial = "Waiting for the end of this phrase";
      const step1 = stepPaceState(state, partial, true, "phrase", 0.05);
      expect(step1.revealed).toBe(0);
      expect(step1.hasPendingBacklog).toBe(false);

      const complete = `${partial}, and another`;
      let revealed = 0;
      for (let i = 0; i < 20; i += 1) {
        revealed = stepPaceState(state, complete, true, "phrase", 0.016).revealed;
      }
      expect(complete.slice(0, revealed)).toBe(`${partial}, `);
    });

    it("stabilizes in-progress Markdown code blocks, tables, and half-written markers", () => {
      expect(stabilizeStreamingMarkdown("Intro\n\n```ts", true)).toBe("Intro");
      expect(stabilizeStreamingMarkdown("Intro\n\n```ts\n", true)).toBe("Intro");
      expect(stabilizeStreamingMarkdown("Intro\n\n```ts\nconst x = 1", true)).toBe(
        "Intro\n\n```ts\nconst x = 1",
      );

      expect(stabilizeStreamingMarkdown("Summary\n\n| A | B |", true)).toBe("Summary");
      expect(stabilizeStreamingMarkdown("Summary\n\n| A | B |\n| --- | ---", true)).toBe("Summary");
      expect(stabilizeStreamingMarkdown("Summary\n\n| A | B |\n| --- | --- |\n| 1 | 2 |", true)).toBe(
        "Summary\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
      );

      expect(stabilizeStreamingMarkdown("Hello **", true)).toBe("Hello ");
      expect(stabilizeStreamingMarkdown("Hello `", true)).toBe("Hello ");
      expect(stabilizeStreamingMarkdown("Hello **bold**", true)).toBe("Hello **bold**");

      expect(stabilizeStreamingMarkdown("Hello **", false)).toBe("Hello **");
    });

    it("matches parseMarkdownIntoBlocks across incremental streaming prefixes of non-math documents and footnotes", () => {
      const doc = [
        "# Overview",
        "",
        "First paragraph with **bold**, [link](https://example.com), and [ref].",
        "",
        "",
        "```ts",
        "const value = 42;",
        "",
        "const next = 43;",
        "```",
        "",
        "---",
        "",
        "- list item one ",
        "",
        "- list item two",
        "",
        "> quoted block",
        "",
        "    indented code line 1",
        "",
        "    indented code line 2",
        "",
        "| Col A | Col B |",
        "| --- | --- |",
        "| 1 | 2 |",
        "",
        "Setext Title",
        "------------",
        "",
        "<div>",
        "",
        "html inner",
        "",
        "</div>",
        "",
        "[ref]: https://example.com",
        "",
        "~~~md",
        "```tilde block```",
        "~~~",
        "",
        "Trailing note with footnote[^1].",
        "",
        "[^1]: Footnote body.",
      ].join("\n");

      for (let end = 1; end <= doc.length; end += 1) {
        const prefix = doc.slice(0, end);
        expect(parseMathAwareMarkdownBlocks(prefix)).toEqual(parseMarkdownIntoBlocks(prefix));
      }
      expect(parseMathAwareMarkdownBlocks(doc)).toEqual(parseMarkdownIntoBlocks(doc));
    });

    it("keeps incremental fence caching in stabilizeStreamingMarkdown exact across prefixes and resets", () => {
      const sample = [
        "Intro paragraph.",
        "",
        "```ts",
        "const a = 1;",
        "```",
        "",
        "~~~py",
        "x = 2",
        "~~~",
        "",
        "| A | B |",
        "| --- | --- |",
        "| 1 | 2 |",
        "",
        "Tail **bold**",
      ].join("\n");

      for (let end = 1; end <= sample.length; end += 1) {
        const prefix = sample.slice(0, end);
        const cachedResult = stabilizeStreamingMarkdown(prefix, true);
        // Force cache reset with an unrelated document, then re-evaluate cold.
        stabilizeStreamingMarkdown("unrelated reset", true);
        const coldResult = stabilizeStreamingMarkdown(prefix, true);
        expect(cachedResult).toBe(coldResult);
      }
    });
  });

  describe("streaming Blur-in UI", () => {
    beforeAll(preloadMarkdownText);

    afterEach(() => {
      cleanup();
      MotionGlobalConfig.skipAnimations = true;
      localStorage.clear();
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("paces MarkdownText, animates Blur-in spans without state churn, and unwraps to plain text once settled", async () => {
      MotionGlobalConfig.skipAnimations = false;
      writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, streamingTextMode: "word" });

      let now = 1000;
      let nextId = 1;
      const frames = new Map<number, FrameRequestCallback>();
      vi.spyOn(performance, "now").mockImplementation(() => now);
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        const id = nextId++;
        frames.set(id, cb);
        return id;
      });
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
        frames.delete(id);
      });

      const stepFrame = (ms: number) => {
        now += ms;
        const queued = Array.from(frames.entries());
        frames.clear();
        for (const [, cb] of queued) cb(now);
      };

      const { container, rerender } = render(
        <MarkdownText streaming preserveStreamingLayout>
          {""}
        </MarkdownText>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      rerender(
        <MarkdownText streaming preserveStreamingLayout>
          {"Hello world from nanobot."}
        </MarkdownText>,
      );

      for (let i = 0; i < 8; i += 1) {
        act(() => stepFrame(16));
      }
      const activeSpans = container.querySelectorAll<HTMLElement>("[data-stream-blur-unit]");
      expect(activeSpans.length).toBeGreaterThan(0);
      expect(activeSpans[activeSpans.length - 1]).toHaveClass("stream-blur-unit");

      vi.useFakeTimers();
      rerender(
        <MarkdownText streaming={false} preserveStreamingLayout>
          {"Hello world from nanobot."}
        </MarkdownText>,
      );

      for (let i = 0; i < 40; i += 1) {
        act(() => stepFrame(16));
      }
      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(container.textContent).toBe("Hello world from nanobot.");
      expect(container.querySelectorAll("[data-stream-blur-unit]")).toHaveLength(0);
      expect(hasActiveStreamingFrames()).toBe(false);
    });

    it("numbers each new code line before the fence closes, without replaying the first line", async () => {
      MotionGlobalConfig.skipAnimations = false;
      const stream = (code: string) => <MarkdownText streaming>{"```ts\n" + code}</MarkdownText>;
      const { rerender } = render(stream("one"));
      const plain = await screen.findByTestId("plain-code-fallback");
      expect(plain).toHaveTextContent(/^one$/);
      const first = screen.getByText("one");

      rerender(stream("one\ntwo"));
      await screen.findByText("2");
      expect(plain).toHaveTextContent(/^1one\s*2/);
      expect(screen.getByText("one")).toBe(first);

      rerender(stream("one\ntwo\nthree"));
      await screen.findByText("3");
      expect(plain).toHaveTextContent(/^1one\s*2two\s*3/);
    });

    it("preserves inline interactive element identity and focus when Blur-in settles", async () => {
      MotionGlobalConfig.skipAnimations = false;
      writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, streamingTextMode: "letter" });
      vi.useFakeTimers();

      const { container, rerender } = render(
        <MarkdownText streaming preserveStreamingLayout>
          {"See [nanobot docs](https://example.com) for details."}
        </MarkdownText>,
      );

      const linkBefore = container.querySelector<HTMLAnchorElement>("a[href='https://example.com']");
      expect(linkBefore).not.toBeNull();
      linkBefore!.focus();
      expect(document.activeElement).toBe(linkBefore);

      rerender(
        <MarkdownText streaming={false} preserveStreamingLayout>
          {"See [nanobot docs](https://example.com) for details."}
        </MarkdownText>,
      );

      act(() => {
        vi.advanceTimersByTime(600);
      });

      const linkAfter = container.querySelector<HTMLAnchorElement>("a[href='https://example.com']");
      expect(linkAfter).toBe(linkBefore);
      expect(document.activeElement).toBe(linkBefore);
    });

    it("marks assistant messages aria-busy while streaming and announces completion politely once", () => {
      const base: UIMessage = {
        id: "a-sr",
        role: "assistant",
        content: "Working on answer",
        isStreaming: true,
        createdAt: Date.now(),
      };
      const { container, rerender } = render(<MessageBubble message={base} />);
      const root = container.querySelector("[data-assistant-message]");
      expect(root).toHaveAttribute("aria-busy", "true");
      expect(screen.queryByText("Assistant finished replying")).not.toBeInTheDocument();

      rerender(<MessageBubble message={{ ...base, isStreaming: false }} />);
      expect(root).not.toHaveAttribute("aria-busy");
      expect(screen.getByText("Assistant finished replying")).toHaveAttribute("aria-live", "polite");
    });
  });
});

describe("prompt-navigator", () => {
  let restoreBrowserFocus: () => void;
  beforeEach(() => {
    restoreBrowserFocus = mockBrowserFocus();
  });

  afterEach(() => restoreBrowserFocus());

  it("opens Ctrl+F only in the active pane and selects a filtered message with Enter", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const jump = vi.fn();
    const props = { messages: [{ id: "one", role: "user" as const, content: "alpha", createdAt: 1 }], onJumpToPrompt: jump };
    const view = render(<PromptNavigator {...props} shortcutEnabled={false} />);
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    view.rerender(<PromptNavigator {...props} shortcutEnabled />);
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const input = await screen.findByRole("combobox", { name: "Search messages" });
    await waitFor(() => expect(input).toHaveFocus());
    await user.keyboard("alpha{Enter}");
    expect(jump).toHaveBeenCalledWith("one");
  });

  it("defaults to all messages without duplicating prompts or including activity, and supports filtering to user prompts", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const jump = vi.fn();
    render(<PromptNavigator messages={[
      { id: "one", role: "user", content: `${"Details ".repeat(50)}Mount`, createdAt: 1 },
      { id: "trace", role: "assistant", kind: "trace", content: "mount command", createdAt: 2 },
      { id: "two", role: "assistant", content: "Mount with FUSE", createdAt: 3 },
    ]} onJumpToPrompt={jump} />);
    await user.click(screen.getByRole("button", { name: "Message navigation" }));
    expect(screen.getByRole("button", { name: "All messages" })).toHaveAttribute("aria-pressed", "true");
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.mouseEnter(options[1]);
    fireEvent.pointerMove(options[1], { pointerType: "touch" });
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.pointerMove(options[1], { pointerType: "mouse" });
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    await user.click(screen.getByRole("button", { name: "My prompts" }));
    expect(screen.getAllByRole("option")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "All messages" }));
    expect(screen.getAllByRole("option")).toHaveLength(2);
    await user.keyboard("mount");
    await screen.findByText("Results: 2");
    expect(screen.getAllByText("Mount", { selector: "mark" })).toHaveLength(2);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(jump).toHaveBeenCalledWith("one");
  });

  it("lets a second Ctrl+F pass through to native browser find and steps next/previous across occurrences", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const preview = vi.fn();
    const jumpMessage = vi.fn();
    render(<PromptNavigator messages={[
      { id: "u1", role: "user", content: "Check token value", createdAt: 1 },
      { id: "a1", role: "assistant", content: "First token then second token in reply", createdAt: 2 },
    ]} onJumpToPrompt={vi.fn()} onJumpToMessage={jumpMessage} onPreviewMatch={preview} />);

    const firstFind = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true });
    act(() => { window.dispatchEvent(firstFind); });
    expect(firstFind.defaultPrevented).toBe(true);
    const input = await screen.findByRole("combobox", { name: "Search messages" });
    await waitFor(() => expect(input).toHaveFocus());

    await user.keyboard("token");
    expect(await screen.findByTestId("prompt-navigator-match-count")).toHaveTextContent("1 / 3");
    expect(input.closest("[data-dialog-backdrop]")).toHaveClass("backdrop-blur-none");
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: "a1", query: "token" }), false);
    await user.keyboard("{Shift>}{F3}{/Shift}");
    expect(screen.getByTestId("prompt-navigator-match-count")).toHaveTextContent("3 / 3");
    await user.keyboard("{F3}");
    expect(screen.getByTestId("prompt-navigator-match-count")).toHaveTextContent("1 / 3");

    await user.click(screen.getByRole("button", { name: "Next match" }));
    expect(screen.getByTestId("prompt-navigator-match-count")).toHaveTextContent("2 / 3");
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: "a1", query: "token", occurrenceIndex: 1 }), true);

    await user.click(screen.getByRole("button", { name: "Next match" }));
    expect(screen.getByTestId("prompt-navigator-match-count")).toHaveTextContent("3 / 3");
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: "u1", query: "token" }), true);

    await user.click(screen.getByRole("button", { name: "Previous match" }));
    expect(screen.getByTestId("prompt-navigator-match-count")).toHaveTextContent("2 / 3");

    await user.clear(input);
    await user.type(input, "reply");
    await waitFor(() => expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ query: "reply" }), false));
    await user.click(screen.getByRole("button", { name: "My prompts" }));
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
    expect(preview).toHaveBeenLastCalledWith(null);
    await user.click(screen.getByRole("button", { name: "All messages" }));
    await user.click(input);
    const secondFind = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true });
    act(() => { window.dispatchEvent(secondFind); });
    expect(secondFind.defaultPrevented).toBe(false);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(preview).toHaveBeenLastCalledWith(null);
  });

  it("shows each message once across overlapping search pages, newest first", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const jump = vi.fn();
    const shared = { chatId: "one", messageId: "shared", preview: "Mount path", cursor: "c", generation: "g" };
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ matches: [shared], messageCursor: "next" }))
      .mockResolvedValueOnce(Response.json({ matches: [shared, { ...shared, messageId: "answer", preview: "Mount drive" }] })));
    try {
      render(<PromptNavigator chatId="one" getToken={() => "token"} messages={[
        { id: "shared", role: "user", content: "Mount path", createdAt: 3 },
      ]} onJumpToPrompt={vi.fn()} onJumpToMessage={jump} />);
      await user.click(screen.getByRole("button", { name: "Message navigation" }));
      await user.keyboard("mount");
      await user.click(await screen.findByRole("button", { name: "More" }));
      await screen.findByText("Results: 2");
      expect(screen.getByRole("option", { name: "Jump to message: Mount drive" })).toBeVisible();
      await user.keyboard("{Enter}");
      expect(jump).toHaveBeenCalledWith({ ...shared, query: "mount" });
    } finally { vi.unstubAllGlobals(); }
  });

  it("does not rescan stale saved bodies when the gateway finds no match", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ matches: [] })));
    try {
      render(<PromptNavigator chatId="one" getToken={() => "token"} messages={[
        { id: "saved", role: "assistant", content: "FUSE from an earlier revision", createdAt: 1 },
        { id: "latest", role: "assistant", content: "FUSE live", isStreaming: true, createdAt: 2 },
      ]} onJumpToPrompt={vi.fn()} />);
      await user.click(screen.getByRole("button", { name: "Message navigation" }));
      await user.keyboard("fuse");
      await screen.findByText("Results: 1");
      expect(screen.getByRole("option")).toHaveAccessibleName("Jump to message: FUSE live");
    } finally { vi.unstubAllGlobals(); }
  });

  it("continues an empty search slice, merges live output once and cancels the old query", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ matches: [], messageCursor: "next" }))
      .mockResolvedValueOnce(Response.json({ matches: [
        { chatId: "one", messageId: "reply", preview: "FUSE answer", cursor: "c", generation: "g" },
      ] }))
      .mockImplementationOnce(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetch);
    try {
      render(<PromptNavigator chatId="one" getToken={() => "token"} messages={[
        { id: "reply", role: "assistant", content: "FUSE answer", isStreaming: true, createdAt: 1 },
      ]} onJumpToPrompt={vi.fn()} />);
      await user.click(screen.getByRole("button", { name: "Message navigation" }));
      await user.keyboard("fuse");
      await screen.findByText("Results: 1");
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(screen.getAllByRole("option")).toHaveLength(1);
      await user.keyboard("xyz");
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
      await user.keyboard("{Escape}");
      expect(fetch.mock.calls[2][1]?.signal?.aborted).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps a long searchable index windowed and keyboard-reachable", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const jump = vi.fn();
    render(<PromptNavigator messages={Array.from({ length: 2000 }, (_, index) => ({
      id: String(index), role: "user", content: `Question ${index}`, createdAt: index + 1,
    }))} onJumpToPrompt={jump} />);
    await user.click(screen.getByRole("button", { name: "Message navigation" }));
    expect(screen.getAllByRole("option", { name: /Jump to message:/ }).length).toBeLessThan(25);
    await user.tab();
    await user.keyboard("{End}");
    await waitFor(() => expect(screen.getByRole("option", { name: "Jump to message: Question 1999" })).toHaveFocus());
    await user.keyboard("{Enter}");
    expect(jump).toHaveBeenCalledWith("1999");
  });

  it("lets users type into prompt search immediately after opening it", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const onJumpToPrompt = vi.fn();
    render(<PromptNavigator messages={[
      { id: "one", role: "user", content: "alpha", createdAt: Date.parse("2026-09-21T00:00:00Z") },
      { id: "two", role: "user", content: "beta", createdAt: Date.parse("2026-09-21T00:01:00Z") },
    ]} onJumpToPrompt={onJumpToPrompt} />);

    await user.tab();
    expect(screen.getByRole("button", { name: "Message navigation" })).toHaveFocus();
    await user.keyboard("{Enter}");
    const search = await screen.findByRole("combobox", { name: "Search messages" });
    await waitFor(() => expect(search).toHaveFocus());
    await user.keyboard("beta");
    expect(search).toHaveValue("beta");
    await waitFor(() => expect(screen.queryByRole("option", { name: "Jump to message: alpha" })).not.toBeInTheDocument());

    await user.tab();
    expect(screen.getByRole("option", { name: "Jump to message: beta" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onJumpToPrompt).toHaveBeenCalledWith("two");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // No destination was mounted by the callback.
    await waitFor(() => expect(screen.getByRole("button", { name: "Message navigation" })).toHaveFocus());
  });


  it("keeps an unknown recovered time blank while the prompt remains navigable", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const onJumpToPrompt = vi.fn();
    render(<PromptNavigator messages={[
      { id: "undated", role: "user", content: "Undated recovered input", createdAt: 0 },
    ]} onJumpToPrompt={onJumpToPrompt} />);
    await user.click(screen.getByRole("button", { name: "Message navigation" }));
    const prompt = screen.getByRole("option", { name: "Jump to message: Undated recovered input" });
    expect(prompt.textContent).toBe("Undated recovered input");
    await user.click(prompt);
    expect(onJumpToPrompt).toHaveBeenCalledWith("undated");
  });

  it("defers Ctrl+F to an open popover but not to its exit animation", async () => {
    render(<>
      <style>{`.test-popover[data-state="open"] { animation-name: enter; }
        .test-popover[data-state="closed"] { animation-name: exit; }`}</style>
      <Popover>
        <PopoverTrigger>Model options</PopoverTrigger>
        <PopoverContent aria-label="Model options" className="test-popover"><button>Choose model</button></PopoverContent>
      </Popover>
      <PromptNavigator messages={[{ id: "one", role: "user", content: "alpha", createdAt: 1 }]} onJumpToPrompt={vi.fn()} />
    </>);
    fireEvent.click(screen.getByRole("button", { name: "Model options" }));
    const popover = screen.getByRole("dialog", { name: "Model options" });
    const option = screen.getByRole("button", { name: "Choose model" });
    fireEvent.keyDown(option, { key: "f", ctrlKey: true });
    expect(screen.queryByRole("combobox", { name: "Search messages" })).not.toBeInTheDocument();

    fireEvent.keyDown(option, { key: "Escape" });
    expect(popover).toHaveAttribute("data-state", "closed");
    expect(popover).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("button", { name: "Model options" }), { key: "f", ctrlKey: true });
    expect(screen.getByRole("combobox", { name: "Search messages" })).toBeInTheDocument();
  });

  it("returns shortcut-opened search to the interrupted editor", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<><input aria-label="Draft" /><PromptNavigator messages={[
      { id: "one", role: "user", content: "alpha", createdAt: 1 },
    ]} onJumpToPrompt={vi.fn()} /></>);
    const editor = screen.getByRole("textbox", { name: "Draft" });
    await user.click(editor);
    await user.keyboard("{Control>}f{/Control}");
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Search messages" })).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(editor).toHaveFocus());
  });
  it("waits for committed IME text, marks matches, and offers a focused recovery", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const jump = vi.fn();
    render(<PromptNavigator messages={[{ id: "one", role: "user", content: `${"Early words ".repeat(9)}beta`, createdAt: 1 }]} onJumpToPrompt={jump} />);
    await user.click(screen.getByRole("button", { name: "Message navigation" }));
    const input = screen.getByRole("combobox", { name: "Search messages" });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "SearchMark" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(jump).not.toHaveBeenCalled();
    expect(screen.getByRole("option", { name: /Jump to message:/ })).toBeVisible();
    fireEvent.compositionEnd(input);
    expect(await screen.findByText("No matching messages")).toBeVisible();
    await user.tab();
    expect(screen.getByRole("button", { name: "Clear search" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    await user.type(input, "BETA");
    expect(await screen.findByText("beta", { selector: "mark" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("Results: 1");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("scrolls only when highlighted option leaves bounds, keeps a single synced highlight, and exposes combobox ARIA", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<PromptNavigator messages={Array.from({ length: 10 }, (_, index) => ({
      id: `m-${index}`, role: "user", content: `Prompt item ${index}`, createdAt: index + 1,
    }))} onJumpToPrompt={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Message navigation" }));
    const input = screen.getByRole("combobox", { name: "Search messages" });
    const listbox = screen.getByRole("listbox", { name: "My messages" });
    expect(input).toHaveAttribute("aria-controls", listbox.id);
    expect(input).toHaveAttribute("aria-expanded", "true");
    listbox.style.paddingTop = "0px";
    listbox.style.paddingBottom = "0px";
    Object.defineProperty(listbox, "clientHeight", { configurable: true, value: 256 });
    Object.defineProperty(listbox, "scrollTop", { configurable: true, writable: true, value: 0 });

    await user.keyboard("{ArrowDown}");
    expect(listbox.scrollTop).toBe(0);
    const second = screen.getByRole("option", { name: "Jump to message: Prompt item 1" });
    expect(input).toHaveAttribute("aria-activedescendant", second.id);
    expect(second).toHaveAttribute("aria-selected", "true");

    await user.tab();
    const first = screen.getByRole("option", { name: "Jump to message: Prompt item 0" });
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(second).toHaveAttribute("aria-selected", "false");
    expect(first).toHaveClass("focus-visible:ring-2");

    for (let step = 0; step < 4; step += 1) {
      await user.keyboard("{ArrowDown}");
      const targetOption = screen.getByRole("option", { name: `Jump to message: Prompt item ${step + 1}` });
      await waitFor(() => expect(targetOption).toHaveFocus());
      if (step < 3) expect(listbox.scrollTop).toBe(0);
    }
    expect(listbox.scrollTop).toBe(64);
  });
});
