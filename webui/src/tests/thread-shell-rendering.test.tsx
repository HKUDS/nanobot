import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PromptRail } from "@/components/thread/PromptRail";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ThreadCameraController } from "@/components/thread/thread-camera";
import { ThreadShell } from "@/components/thread/ThreadShell";
import { canonicalThreadPayload } from "./thread-test-payload";
import { makeClient, wrap, session, resetThreadSubtest, setupThreadShell } from "./thread-shell-fixtures";
import { transcriptFromSimpleMessages, httpJson } from "./thread-shell-payloads";
import { optionsSettings } from "./thread-shell-settings";

interface ThreadResizeObserverInstance {
  elements: Element[];
  callback: ResizeObserverCallback;
}

function stubThreadResizeObserver() {
  const original = globalThis.ResizeObserver;
  const observers: ThreadResizeObserverInstance[] = [];
  class MockResizeObserver {
    elements: Element[] = [];
    callback: ResizeObserverCallback;

    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      observers.push(this);
    }

    observe(element: Element) {
      this.elements.push(element);
    }

    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  return {
    observers,
    restore: () => vi.stubGlobal("ResizeObserver", original),
  };
}

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("pages Ctrl+F hits only in the active chat and opens a cold reply by its replay cursor", async () => {
    const requests: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/session-search")) {
        const request = JSON.parse(String(init?.body));
        requests.push(request);
        const id = request.messageCursor ? "old" : "recent";
        return httpJson({ matches: [{ chatId: "mount", messageId: id, preview: `${id} FUSE`, cursor: id, generation: "g" }],
          ...(!request.messageCursor && { messageCursor: "more" }) });
      }
      if (url.includes("after=old")) return httpJson({ schemaVersion: 3, projection: "events", events: [
        { event: "message", chat_id: "mount", projection_id: "old", text: "old FUSE" },
      ], page: { user_message_offset: 0, has_more_before: false, has_more_after: true, history_generation: "g" } });
      if (url.includes("/webui-thread")) return httpJson(transcriptFromSimpleMessages([{ role: "user", content: "Latest question" }]));
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(makeClient(), <ThreadShell session={session("mount")} title="Mount" onToggleSidebar={() => {}} />));
    await screen.findByText("Latest question");
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const input = await screen.findByRole("combobox", { name: "Search messages" });
    fireEvent.change(input, { target: { value: "fuse" } });
    fireEvent.click(await screen.findByRole("button", { name: "More" }));
    fireEvent.click(await screen.findByRole("option", { name: /old FUSE/ }));
    const scope = { query: "fuse", chatIds: ["mount"], mode: "messages" };
    expect(requests).toEqual([scope, { ...scope, messageCursor: "more" }]);
    expect((await screen.findByText("old FUSE")).closest("[data-search-hit-id]")).toHaveAttribute("data-search-hit-id", "old");
  });

  it("finds text past the reply preview with Ctrl+F and jumps to the matching table", async () => {
    const reply = `${"Installation notes. ".repeat(16)}\n\n| Mode | Requires |\n| --- | --- |\n| Mount | FUSE |`;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/session-search")) return httpJson({ matches: [
        { chatId: "mount", messageId: "answer", preview: "…Mount | FUSE |", cursor: "c", generation: "g" },
      ] });
      if (String(input).includes("/prompts")) return httpJson({ prompts: [{
        id: "question", preview: "Dependencies?", answerPreview: reply.slice(0, 240), createdAt: 1,
        cursor: "0", turnId: "turn",
      }] });
      if (String(input).includes("/webui-thread")) return httpJson({ ...transcriptFromSimpleMessages([
        { id: "question", role: "user", content: "Dependencies?" },
        { id: "answer", role: "assistant", content: reply },
      ]), page: { user_message_offset: 0, has_more_before: false, has_more_after: false, history_generation: "g" } });
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(makeClient(), <ThreadShell session={session("mount")} title="Mount" onToggleSidebar={() => {}} />,
      null, "tok", ["webui.prompt-navigation.v1"]));
    const cell = await screen.findByRole("cell", { name: "FUSE" });
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const input = await screen.findByRole("combobox", { name: "Search messages" });
    fireEvent.change(input, { target: { value: "fuse" } });
    expect(await screen.findByText("FUSE", { selector: "mark" })).toBeVisible();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(cell.closest("[data-search-hit-id]")).toHaveAttribute("data-search-hit-id", "answer"));
  });

  it("keeps rendered media mounted across metadata updates and token rotation and avoids redundant canonical refresh scrolls", async () => {
    // Keeps rendered media mounted for metadata-only session updates.
    {
      const client = makeClient();
      let historyCalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Achat-a/webui-thread")) {
          historyCalls += 1;
          const thread = transcriptFromSimpleMessages([
            { role: "user", content: "question" },
            { role: "assistant", content: "answer" },
          ]);
          const answer = thread.events.find((event) => event.event === "message" && event.text === "answer");
          if (answer?.event === "message") answer.media_urls = [{ url: "/api/media/stable/image", name: "answer.png" }];
          return httpJson(thread);
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("answer")).toBeInTheDocument());
      const image = screen.getByRole("img", { name: "answer.png" });
      expect(historyCalls).toBe(1);
      await act(async () => { client._emitSessionUpdate("chat-a", "metadata"); });
      expect(historyCalls).toBe(1);
      expect(screen.getByRole("img", { name: "answer.png" })).toBe(image);
      await resetThreadSubtest();
    }

    // Keeps rendered media mounted when the auth token rotates.
    {
      const client = makeClient();
      let historyCalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Atoken-media/webui-thread")) {
          historyCalls += 1;
          const thread = transcriptFromSimpleMessages([
            { role: "user", content: "question" },
            { role: "assistant", content: "answer" },
          ]);
          const answer = thread.events.find((event) => event.event === "message" && event.text === "answer");
          if (answer?.event === "message") answer.media_urls = [{ url: "/api/media/stable/token-image", name: "token-answer.png" }];
          return httpJson(thread);
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      const view = (token: string) => wrap(client, <ThreadShell session={session("token-media")} title="Token media" onToggleSidebar={() => {}} />, null, token);
      const { rerender } = render(view("tok-old"));
      await waitFor(() => expect(screen.getByText("answer")).toBeInTheDocument());
      const image = screen.getByRole("img", { name: "token-answer.png" });
      rerender(view("tok-new"));
      await act(async () => Promise.resolve());
      expect(historyCalls).toBe(1);
      expect(screen.getByRole("img", { name: "token-answer.png" })).toBe(image);
      await resetThreadSubtest();
    }

    // Does not scroll again when canonical history refreshes after a session update.
    const client = makeClient();
    const jumpTo = vi.spyOn(ThreadCameraController.prototype, "jumpTo");
    let historyCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Achat-a/webui-thread")) {
        historyCalls += 1;
        return httpJson(transcriptFromSimpleMessages(historyCalls === 1
          ? [{ role: "user", content: "question" }]
          : [
              { role: "user", content: "question" },
              { role: "assistant", content: "canonical answer" },
            ]));
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    try {
      render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("question")).toBeInTheDocument());
      await waitFor(() => expect(jumpTo).toHaveBeenCalled());
      await act(async () => {
        for (let i = 0; i < 8; i += 1) {
          await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        }
      });
      jumpTo.mockClear();
      await act(async () => { client._emitSessionUpdate("chat-a"); });
      await waitFor(() => expect(historyCalls).toBe(2));
      await waitFor(() => expect(screen.getByText("canonical answer")).toBeInTheDocument());
      expect(jumpTo).not.toHaveBeenCalled();
    } finally {
      jumpTo.mockRestore();
    }
  });

  it("keeps active completion follow alive across refreshes and scrolls to bottom when opening from blank new-chat", async () => {
    {
      const resizeObserver = stubThreadResizeObserver();
      const client = makeClient();
      let historyCalls = 0;
      const pendingRefresh = new Promise<ReturnType<typeof httpJson>>(() => {});
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Achat-follow/webui-thread")) {
          historyCalls += 1;
          if (historyCalls > 1) return pendingRefresh;
          return httpJson(transcriptFromSimpleMessages([
            { role: "user", content: "old question" },
            { role: "assistant", content: "old answer" },
          ]));
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      const requestFrame = vi.spyOn(window, "requestAnimationFrame");
      const cancelFrame = vi.spyOn(window, "cancelAnimationFrame");
      try {
        const { container } = render(wrap(client, <ThreadShell session={session("chat-follow")} title="Chat follow" onToggleSidebar={() => {}} />));
        await waitFor(() => expect(screen.getByText("old answer")).toBeInTheDocument());
        const scroller = container.querySelector(".thread-viewport-scrollbar") as HTMLElement;
        Object.defineProperties(scroller, {
          scrollHeight: { configurable: true, value: 2_000 },
          clientHeight: { configurable: true, value: 500 },
          scrollTop: { configurable: true, writable: true, value: 1_500 },
          scrollTo: { configurable: true, value: ({ top }: ScrollToOptions) => { if (typeof top === "number") scroller.scrollTop = top; } },
        });
        fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "new question" } });
        fireEvent.click(screen.getByRole("button", { name: "Send message" }));
        await waitFor(() => expect(screen.getByText("new question")).toBeInTheDocument());
        await act(async () => {
          client._emitChat("chat-follow", { event: "delta", chat_id: "chat-follow", text: "new answer" });
        });
        await waitFor(() => expect(screen.getByText("new answer")).toBeInTheDocument());
        requestFrame.mockImplementation(() => 9_001);
        cancelFrame.mockImplementation(() => undefined);
        cancelFrame.mockClear();
        Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 2_120 });
        const messageContent = screen.getByTestId("thread-message-region").firstElementChild;
        const contentObserver = resizeObserver.observers.find((observer) => observer.elements.includes(messageContent!));
        expect(contentObserver).toBeDefined();
        act(() => { contentObserver!.callback([], contentObserver as unknown as ResizeObserver); });
        expect(requestFrame).toHaveBeenCalled();
        cancelFrame.mockClear();
        act(() => { client._emitSessionUpdate("chat-follow", "thread"); });
        expect(cancelFrame).not.toHaveBeenCalledWith(9_001);
        expect(historyCalls).toBe(2);
      } finally {
        requestFrame.mockRestore();
        cancelFrame.mockRestore();
        resizeObserver.restore();
      }
      await resetThreadSubtest();
    }

    const client = makeClient();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Achat-a/webui-thread")) {
        return httpJson(transcriptFromSimpleMessages([
          { role: "user", content: "question" },
          { role: "assistant", content: "loaded answer" },
        ]));
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("thread-viewport-scrollbar") ? 2400 : 0;
    });
    const clientHeightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("thread-viewport-scrollbar") ? 600 : 0;
    });
    try {
      const { rerender } = render(wrap(client, <ThreadShell session={null} title="nanobot" onToggleSidebar={() => {}} />));
      expect(screen.getByTestId("thread-welcome-layout")).toHaveAttribute("data-layout", "hero");
      await act(async () => {
        rerender(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
      });
      await waitFor(() => expect(screen.getByText("loaded answer")).toBeInTheDocument());
      const messageScroller = screen.getByTestId("thread-message-region");
      await waitFor(() => expect(messageScroller.scrollTop).toBe(1800));
    } finally {
      scrollHeightSpy.mockRestore();
      clientHeightSpy.mockRestore();
    }
  });

  it("does not re-render ThreadComposer or PromptRail across 40 consecutive assistant streaming delta flushes", async () => {
    const composerMemo = ThreadComposer as unknown as { type: (...args: unknown[]) => unknown };
    const railMemo = PromptRail as unknown as { type: (...args: unknown[]) => unknown };

    for (const capabilities of [
      ["webui.model-options.v1", "webui.prompt-navigation.v1"],
      ["webui.model-options.v1"],
    ]) {
      const composerSpy = vi.spyOn(composerMemo, "type");
      const railSpy = vi.spyOn(railMemo, "type");
      const onShellCommit = vi.fn();
      const chatId = capabilities.includes("webui.prompt-navigation.v1")
        ? "stream-perf-indexed"
        : "stream-perf-local";
      const client = makeClient();
      const historyPayload = canonicalThreadPayload({
        schemaVersion: 3,
        messages: [
          { id: "m-0", role: "user", content: "First question", turnId: "turn-1", createdAt: 1_000 },
          {
            id: "m-1",
            role: "assistant",
            content: "First answer",
            turnId: "turn-1",
            createdAt: 1_001,
            usage: { prompt_tokens: 10_000, completion_tokens: 200, total_tokens: 10_200, context_tokens: 10_000 },
            contextWindowTokens: 200_000,
          },
          { id: "m-2", role: "user", content: "Second question", turnId: "turn-2", createdAt: 1_002 },
          {
            id: "m-3",
            role: "assistant",
            content: "Second answer",
            turnId: "turn-2",
            createdAt: 1_003,
            usage: { prompt_tokens: 14_000, completion_tokens: 250, total_tokens: 14_250, context_tokens: 14_000 },
            contextWindowTokens: 200_000,
          },
        ],
      })!;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/prompts")) {
          return Response.json({
            prompts: [
              { id: "m-0", preview: "First question", answerPreview: "First answer", createdAt: 1_000, cursor: "0", turnId: "turn-1" },
              { id: "m-2", preview: "Second question", answerPreview: "Second answer", createdAt: 1_002, cursor: "1", turnId: "turn-2" },
            ],
            revision: "rev-1",
          });
        }
        if (url.includes(`/api/sessions/websocket%3A${chatId}/webui-thread`)) {
          return httpJson(historyPayload);
        }
        return new Response("{}", { status: 404 });
      }));

      try {
        render(wrap(
          client,
          <Profiler id="streaming-hot-path" onRender={onShellCommit}>
            <ThreadShell
              session={session(chatId)}
              title="Streaming perf"
              onToggleSidebar={() => {}}
              settingsSnapshot={optionsSettings()}
            />
          </Profiler>,
          null,
          "tok",
          capabilities,
        ));

        await screen.findByText("Second answer");
        expect(screen.getByTestId("composer-context-usage")).toBeInTheDocument();
        await waitFor(() => {
          expect(screen.getAllByRole("button", { name: /Jump to message:/ })).toHaveLength(2);
        });

        const input = screen.getByLabelText("Message input");
        fireEvent.change(input, { target: { value: "Third question" } });
        fireEvent.click(screen.getByRole("button", { name: "Send message" }));
        expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
        await waitFor(() => {
          expect(screen.getAllByRole("button", { name: /Jump to message:/ })).toHaveLength(3);
        });

        const activeTurnId = client.getRunTurnId(chatId)!;
        expect(activeTurnId).toEqual(expect.any(String));

        vi.useFakeTimers({
          toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"],
        });
        await act(async () => {
          client._emitChat(chatId, {
            event: "delta",
            chat_id: chatId,
            turn_id: activeTurnId,
            stream_id: "answer-3",
            turn_seq: 2,
            text: "chunk-0",
            response_input_ids: [`user:${activeTurnId}`],
          });
          await vi.advanceTimersByTimeAsync(68);
        });
        expect(screen.getByText("chunk-0")).toBeInTheDocument();

        composerSpy.mockClear();
        railSpy.mockClear();
        onShellCommit.mockClear();

        for (let step = 1; step <= 40; step += 1) {
          await act(async () => {
            client._emitChat(chatId, {
              event: "delta",
              chat_id: chatId,
              turn_id: activeTurnId,
              stream_id: "answer-3",
              turn_seq: step + 2,
              text: ` chunk-${step}`,
              response_input_ids: [`user:${activeTurnId}`],
            });
            await vi.advanceTimersByTimeAsync(68);
          });
        }

        expect(onShellCommit.mock.calls.length).toBeGreaterThanOrEqual(40);
        expect(composerSpy).toHaveBeenCalledTimes(0);
        expect(railSpy).toHaveBeenCalledTimes(0);
        expect(screen.getByText(/chunk-0 chunk-1 .* chunk-40/)).toBeInTheDocument();

        const fullText = Array.from({ length: 41 }, (_, idx) => `chunk-${idx}`).join(" ");
        act(() => {
          client._emitChat(chatId, {
            event: "stream_end",
            chat_id: chatId,
            turn_id: activeTurnId,
            stream_id: "answer-3",
            turn_seq: 44,
            text_from_seq: 2,
            text: fullText,
            response_input_ids: [`user:${activeTurnId}`],
          });
          client._emitChat(chatId, {
            event: "turn_end",
            chat_id: chatId,
            turn_id: activeTurnId,
            turn_seq: 45,
            outcome: "completed",
          });
        });

        vi.useRealTimers();
        await waitFor(() => {
          expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
        });
        expect(composerSpy).toHaveBeenCalled();
        fireEvent.pointerEnter(screen.getByRole("button", { name: "Jump to message: Third question" }));
        expect(await screen.findByTestId("prompt-rail-preview")).toHaveTextContent(/chunk-0 chunk-1/);
      } finally {
        vi.useRealTimers();
        composerSpy.mockRestore();
        railSpy.mockRestore();
        await resetThreadSubtest();
      }
    }
  });

  it("shows the header PromptNavigator trigger on narrow desktop containers where PromptRail hides", async () => {
    const observations: Array<{ target: Element; callback: ResizeObserverCallback }> = [];
    const OriginalResizeObserver = globalThis.ResizeObserver;
    vi.stubGlobal("ResizeObserver", class {
      private callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) { this.callback = callback; }
      observe(target: Element) { observations.push({ target, callback: this.callback }); }
      unobserve(target: Element) {
        for (let i = observations.length - 1; i >= 0; i -= 1) {
          if (observations[i].callback === this.callback && observations[i].target === target) observations.splice(i, 1);
        }
      }
      disconnect() {
        for (let i = observations.length - 1; i >= 0; i -= 1) {
          if (observations[i].callback === this.callback) observations.splice(i, 1);
        }
      }
    });
    const client = makeClient();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Anarrow-desktop-rail/webui-thread")) {
        return httpJson(transcriptFromSimpleMessages([
          { role: "user", content: "Prompt one" },
          { role: "assistant", content: "Answer one" },
        ]));
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    try {
      const { container } = render(wrap(
        client,
        <ThreadShell session={session("narrow-desktop-rail")} title="Narrow desktop" onToggleSidebar={() => {}} />,
      ));
      await screen.findByText("Answer one");
      const conversation = container.querySelector<HTMLElement>(".thread-conversation")!;
      const notifyWidth = (width: number) => {
        const entry = { target: conversation, contentRect: { width, height: 800 } } as unknown as ResizeObserverEntry;
        for (const item of observations) {
          if (item.target === conversation) item.callback([entry], {} as ResizeObserver);
        }
      };

      act(() => notifyWidth(1100));
      expect(container.querySelector("[data-prompt-navigator-trigger]")).toBeNull();

      act(() => notifyWidth(720));
      expect(await screen.findByRole("button", { name: "Message navigation" })).toHaveAttribute("data-prompt-navigator-trigger");
    } finally {
      vi.stubGlobal("ResizeObserver", OriginalResizeObserver);
    }
  });
});
