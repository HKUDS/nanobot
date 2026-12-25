import { useState } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ActiveDialoguesPanel } from "@/components/session/ActiveDialoguesPanel";
import { MessageBubble, MessageCopyButton } from "@/components/MessageBubble";
import { SubagentDecisionCard } from "@/components/thread/SubagentDecisionCard";
import { SubagentTaskDock } from "@/components/thread/SubagentTaskDock";
import { SubagentTasksProvider } from "@/components/thread/SubagentTasks";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import { ThreadToastViewport, ToastProvider } from "@/components/ui/toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useActiveDialogues, useDialogueFeed } from "@/hooks/use-active-dialogues";
import { ThreadVisibilityContext } from "@/hooks/useThreadVisibility";
import i18n, { loadLocaleResources } from "@/i18n";
import {
  ApiError,
  answerSubagentTask,
  backgroundActiveTurn,
  spawnSubagentTask,
} from "@/lib/api";
import * as clipboard from "@/lib/clipboard";
import { parseWebuiThreadPayload } from "@/lib/endpoints/history";
import { NanobotClient } from "@/lib/nanobot-client";
import { createSubagentTaskStore } from "@/lib/subagent-task-store";
import { historyContentSnapshot, projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import { ThreadTranscript } from "@/lib/thread-transcript";
import { WebuiThreadCache } from "@/lib/webui-thread-cache";
import type {
  ActiveDialogueRow,
  SubagentPendingQuestion,
  SubagentTaskSnapshot,
  ThreadProjectionEvent,
  UIMessage,
} from "@/lib/types";

function makeQuestion(overrides: Partial<SubagentPendingQuestion> = {}): SubagentPendingQuestion {
  return {
    id: "q-1",
    context: "Checked 4 vendors; lowest price is 329 vs 300 cap.",
    question: "Raise budget cap to 350 or stop here?",
    options: ["Raise to 350", "Stop here"],
    asked_at: 101,
    ...overrides,
  };
}

function makeTask(overrides: Partial<SubagentTaskSnapshot> = {}): SubagentTaskSnapshot {
  return {
    task_id: "task-1",
    session_key: "websocket:task-1",
    parent_session_key: "websocket:parent-1",
    title: "Compare vendor quotes",
    task_description: "Check vendor pricing under 300",
    model_preset: null,
    state: "running",
    promoted: false,
    revision: 1,
    origin_turn_id: "turn-1",
    origin_message_id: null,
    created_at: 100,
    completed_at: null,
    elapsed_seconds: 5,
    result: null,
    stop_reason: null,
    error: null,
    pending_question: null,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Async job control & attention-preserving decision card", () => {
  const sessionListeners = new Set<(chatId: string, scope: string) => void>();
  const statusListeners = new Set<(status: "connecting" | "open" | "closed") => void>();
  const requestMutation = vi.fn();
  const host = {
    requestMutation,
    onSessionUpdate: (fn: (chatId: string, scope: string) => void) => {
      sessionListeners.add(fn);
      return () => { sessionListeners.delete(fn); };
    },
    onStatus: (fn: (status: "connecting" | "open" | "closed") => void) => {
      statusListeners.add(fn);
      return () => { statusListeners.delete(fn); };
    },
  };
  const client = {
    ...host,
    subagentTasks: createSubagentTaskStore(host),
    threadCache: new WebuiThreadCache(),
  };

  beforeEach(async () => {
    sessionListeners.clear();
    statusListeners.clear();
    requestMutation.mockReset();
    client.subagentTasks = createSubagentTaskStore(host);
    vi.stubGlobal("fetch", vi.fn());
    localStorage.clear();
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function Harness({
    onSend = vi.fn(),
    onSpawnBackground,
    onBackgroundTurn,
    onOpenPromotedChat,
    onJumpToTurn,
    messages,
    nonBlockingSend = false,
    isStreaming = false,
  }: {
    onSend?: ReturnType<typeof vi.fn>;
    onSpawnBackground?: ReturnType<typeof vi.fn>;
    onBackgroundTurn?: ReturnType<typeof vi.fn>;
    onOpenPromotedChat?: ReturnType<typeof vi.fn>;
    onJumpToTurn?: ReturnType<typeof vi.fn>;
    messages?: UIMessage[];
    nonBlockingSend?: boolean;
    isStreaming?: boolean;
  }) {
    const [composerTyping, setComposerTyping] = useState(false);
    return (
      <TooltipProvider>
        <ToastProvider scopeKey="websocket:parent-1">
          <ThreadToastViewport />
          <ThreadVisibilityContext.Provider value={true}>
            <SubagentTasksProvider
              client={client}
              sessionKey="websocket:parent-1"
              token="tok"
              enabled
              historyEnabled
              active
              composerTyping={composerTyping}
              onOpenPromotedChat={onOpenPromotedChat}
            >
              <div className="thread-conversation">
                {messages ? (
                  <ThreadMessages
                    messages={messages}
                    isStreaming={isStreaming}
                    activeTurnId={isStreaming ? [...messages].reverse().find((m) => m.role === "user")?.turnId ?? null : null}
                  />
                ) : null}
                <div className="thread-composer-stack">
                  <SubagentDecisionCard onJumpToTurn={onJumpToTurn} />
                  <SubagentTaskDock inputKey="prompt-1" onJumpToTurn={onJumpToTurn} />
                  <ThreadComposer
                    onSend={onSend}
                    onStop={vi.fn()}
                    onSpawnBackground={onSpawnBackground}
                    onBackgroundTurn={onBackgroundTurn}
                    onActiveTypingChange={setComposerTyping}
                    nonBlockingSend={nonBlockingSend}
                    isStreaming={isStreaming}
                    autoFocus={false}
                  />
                </div>
              </div>
            </SubagentTasksProvider>
          </ThreadVisibilityContext.Provider>
        </ToastProvider>
      </TooltipProvider>
    );
  }

  it("enforces the Horvitz idle-boundary rule while typing, shows calm amber dock pill, and auto-expands after send", async () => {
    let tasks: SubagentTaskSnapshot[] = [makeTask({ state: "running", revision: 1 })];
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).endsWith("/subagents")) return jsonResponse({ tasks });
      return jsonResponse({ events: [], page: { has_more_before: false, user_message_offset: 0 } });
    });
    const onSend = vi.fn(() => true);

    render(<Harness onSend={onSend} />);
    await screen.findByTestId("subagent-dock-live");

    // User focuses main composer and actively types a draft.
    const mainInput = screen.getByLabelText("Message input");
    fireEvent.focus(mainInput);
    fireEvent.change(mainInput, { target: { value: "Working on my next thought" } });
    expect(mainInput).toHaveFocus();

    // Background task transitions to waiting_input while user is actively typing.
    tasks = [
      makeTask({
        state: "waiting_input",
        revision: 2,
        stop_reason: "ask_user",
        pending_question: makeQuestion(),
      }),
    ];
    act(() => {
      for (const listener of sessionListeners) listener("parent-1", "subagents");
    });

    // Calm amber indicator appears in dock, decision card MUST NOT pop open or steal focus!
    expect(await screen.findByTestId("subagent-dock-waiting")).toHaveTextContent("Needs decision: 1");
    expect(screen.queryByTestId("subagent-decision-card")).not.toBeInTheDocument();
    expect(mainInput).toHaveFocus();
    expect(mainInput).toHaveValue("Working on my next thought");

    // Once the user submits their draft (idle boundary), the decision card smoothly auto-reveals!
    fireEvent.keyDown(mainInput, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("Working on my next thought", undefined, undefined);
    expect(mainInput).toHaveValue("");

    const card = await screen.findByTestId("subagent-decision-card");
    expect(within(card).getByTestId("subagent-decision-context")).toHaveTextContent("lowest price is 329");
    expect(within(card).getByTestId("subagent-decision-question")).toHaveTextContent("Raise budget cap to 350 or stop here?");
    expect(within(card).getByTestId("subagent-decision-disclaimer")).toHaveTextContent(
      "Clarifies this task only; does not authorize actions.",
    );
    // When all visible dock tasks are waiting_input and covered by the open decision card, hide the empty dock shelf.
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
  });

  it("reveals decision card immediately when clicking a waiting task in the dock while typing, and supports minimizing without discarding", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    let tasks: SubagentTaskSnapshot[] = [makeTask({ state: "running", revision: 1 })];
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).endsWith("/subagents")) return jsonResponse({ tasks });
      return jsonResponse({ events: [], page: { has_more_before: false, user_message_offset: 0 } });
    });

    render(<Harness onSend={vi.fn(() => true)} />);
    await screen.findByTestId("subagent-dock-live");

    const mainInput = screen.getByLabelText("Message input");
    fireEvent.focus(mainInput);
    fireEvent.change(mainInput, { target: { value: "Keep my main draft intact" } });

    tasks = [
      makeTask({
        state: "waiting_input",
        revision: 2,
        stop_reason: "ask_user",
        pending_question: makeQuestion(),
      }),
    ];
    act(() => {
      for (const listener of sessionListeners) listener("parent-1", "subagents");
    });
    await screen.findByTestId("subagent-dock-waiting");
    expect(screen.queryByTestId("subagent-decision-card")).not.toBeInTheDocument();

    // Clicking the amber waiting dock pill reveals the decision card directly without leaving a duplicate/empty dock behind.
    await user.click(screen.getByTestId("subagent-task-dock-trigger"));

    const card = await screen.findByTestId("subagent-decision-card");
    expect(card).toBeVisible();
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();
    expect(mainInput).toHaveValue("Keep my main draft intact");

    // Minimizing collapses card back into the dock pill without discarding the question.
    await user.click(within(card).getByTestId("subagent-decision-collapse"));
    expect(screen.queryByTestId("subagent-decision-card")).not.toBeInTheDocument();
    expect(screen.getByTestId("subagent-dock-waiting")).toHaveTextContent("Needs decision: 1");

    // Clicking the waiting task row in the dock re-opens the decision card while preserving the draft.
    await user.click(screen.getByTestId("subagent-task-dock-trigger"));
    const taskRowButton = await screen.findByRole("button", { name: /^Compare vendor quotes/ });
    await user.click(taskRowButton);
    const reopenedCard = await screen.findByTestId("subagent-decision-card");
    expect(reopenedCard).toBeVisible();
    expect(mainInput).toHaveValue("Keep my main draft intact");

    // Minimizing again and sending the main draft later does NOT re-pop the manually minimized question.
    await user.click(within(reopenedCard).getByTestId("subagent-decision-collapse"));
    expect(screen.queryByTestId("subagent-decision-card")).not.toBeInTheDocument();
    fireEvent.focus(mainInput);
    fireEvent.keyDown(mainInput, { key: "Enter" });
    await waitFor(() => expect(mainInput).toHaveValue(""));
    expect(screen.queryByTestId("subagent-decision-card")).not.toBeInTheDocument();
  });

  it("answers via 1-click option or isolated custom reply without mutating main draft, paginates multiple questions, and surfaces 409 via toast", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const waiting1 = makeTask({
      task_id: "task-1",
      session_key: "websocket:task-1",
      title: "Compare vendor quotes",
      state: "waiting_input",
      revision: 2,
      stop_reason: "ask_user",
      pending_question: makeQuestion({ id: "q-1" }),
    });
    const waiting2 = makeTask({
      task_id: "task-2",
      session_key: "websocket:task-2",
      title: "Draft release notes",
      created_at: 105,
      state: "waiting_input",
      revision: 2,
      stop_reason: "ask_user",
      pending_question: makeQuestion({
        id: "q-2",
        context: "Collected 12 merged PRs since v0.9.",
        question: "Include internal refactors in changelog?",
        options: ["User-facing only", "Include all"],
      }),
    });
    const tasks: SubagentTaskSnapshot[] = [waiting1, waiting2];
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/subagents")) return jsonResponse({ tasks });
      if (url.includes("/webui-thread")) {
        return jsonResponse({
          schemaVersion: 3,
          sessionKey: "websocket:task-1",
          projection: "events",
          revision: "rev-1",
          events: [],
          page: { has_more_before: false, user_message_offset: 0 },
        });
      }
      return jsonResponse({}, 404);
    });

    render(<Harness />);
    const card = await screen.findByTestId("subagent-decision-card");
    expect(within(card).getByTestId("subagent-decision-counter")).toHaveTextContent("1/2");

    // Typing in main composer and custom reply input stay completely isolated.
    const mainInput = screen.getByLabelText("Message input");
    fireEvent.change(mainInput, { target: { value: "Main composer thought" } });
    const customInput = within(card).getByTestId("subagent-decision-input");
    fireEvent.change(customInput, { target: { value: "Cap at 330 max" } });
    expect(mainInput).toHaveValue("Main composer thought");
    expect(customInput).toHaveValue("Cap at 330 max");

    // Switch to question 2 and answer via 1-click option pill.
    await user.click(within(card).getByRole("button", { name: "Next question" }));
    expect(within(card).getByTestId("subagent-decision-counter")).toHaveTextContent("2/2");
    expect(within(card).getByTestId("subagent-decision-question")).toHaveTextContent(
      "Include internal refactors in changelog?",
    );

    requestMutation.mockResolvedValueOnce({
      task: {
        ...waiting2,
        revision: 3,
        state: "queued",
        stop_reason: null,
        pending_question: null,
      },
    });
    await user.click(within(card).getByRole("button", { name: "User-facing only" }));

    await waitFor(() => expect(requestMutation).toHaveBeenCalledWith(
      "subagent.answer",
      {
        session_key: "websocket:parent-1",
        task_id: "task-2",
        question_id: "q-2",
        reply: "User-facing only",
      },
      20_000,
    ));

    // Card smoothly falls back to remaining question 1 with its preserved local reply draft!
    await waitFor(() => {
      expect(screen.getByTestId("subagent-decision-question")).toHaveTextContent(
        "Raise budget cap to 350 or stop here?",
      );
    });
    expect(screen.getByTestId("subagent-decision-input")).toHaveValue("Cap at 330 max");
    expect(mainInput).toHaveValue("Main composer thought");

    // Inspect drawer also renders the decision controls cleanly.
    await user.click(screen.getByTestId("subagent-decision-inspect"));
    const drawer = await screen.findByRole("complementary", { name: "Compare vendor quotes" });
    expect(within(drawer).getByTestId("subagent-drawer-decision")).toBeVisible();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Compare vendor quotes" })).not.toBeInTheDocument());

    // 409 error is surfaced via Toast (and preserves local draft until refresh resolves it).
    requestMutation.mockRejectedValueOnce(new ApiError(409, "Question already answered"));
    const input = screen.getByTestId("subagent-decision-input");
    fireEvent.submit(input.closest("form")!);
    expect(await screen.findByText("This question was already resolved.")).toBeInTheDocument();

    // Successful custom reply closes the decision card and leaves main composer draft untouched.
    requestMutation.mockResolvedValueOnce({
      task: {
        ...waiting1,
        revision: 3,
        state: "running",
        stop_reason: null,
        pending_question: null,
      },
    });
    fireEvent.submit(screen.getByTestId("subagent-decision-input").closest("form")!);
    await waitFor(() => expect(screen.queryByTestId("subagent-decision-card")).not.toBeInTheDocument());
    expect(mainInput).toHaveValue("Main composer thought");
  });

  it("supports queued prompt Run in background, mid-turn Move to background + Ctrl+Shift+B, and idle Alt+Enter / background send", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const onSpawnBackground = vi.fn().mockResolvedValue(true);
    const onBackgroundTurn = vi.fn().mockResolvedValue(true);
    const onSend = vi.fn(() => true);

    const view = render(
      <ToastProvider scopeKey="websocket:parent-1">
        <ThreadToastViewport />
        <ThreadComposer
          onSend={onSend}
          onStop={vi.fn()}
          onSpawnBackground={onSpawnBackground}
          onBackgroundTurn={onBackgroundTurn}
          isStreaming
          autoFocus={false}
        />
      </ToastProvider>,
    );

    // Mid-turn Move to background button + Ctrl+Shift+B shortcut.
    const bgTurnBtn = screen.getByTestId("composer-background-turn");
    expect(bgTurnBtn).toBeVisible();
    await user.click(bgTurnBtn);
    expect(onBackgroundTurn).toHaveBeenCalledTimes(1);

    const input = screen.getByLabelText("Message input");
    fireEvent.keyDown(input, { key: "B", code: "KeyB", ctrlKey: true, shiftKey: true });
    expect(onBackgroundTurn).toHaveBeenCalledTimes(2);

    // Queue a prompt while streaming -> Run in background button appears beside Send now.
    fireEvent.change(input, { target: { value: "Audit test coverage in parallel" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("group", { name: "Waiting to send" })).toBeVisible();
    const queuedBgBtn = screen.getByTestId("queued-prompt-background");
    expect(queuedBgBtn).toHaveTextContent("Run in background");

    // Failed queued background spawn retains the queued prompt and reports via Toast.
    onSpawnBackground.mockRejectedValueOnce(new Error("Queue saturated"));
    await user.click(queuedBgBtn);
    expect(await screen.findByText("Queue saturated")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Waiting to send" })).toBeVisible();

    // Successful queued background spawn dispatches and clears queued prompt cleanly.
    onSpawnBackground.mockResolvedValueOnce(true);
    await user.click(screen.getByTestId("queued-prompt-background"));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument());
    expect(onSpawnBackground).toHaveBeenLastCalledWith("Audit test coverage in parallel", undefined);

    // Idle state: no extra background button when empty!
    view.rerender(
      <ToastProvider scopeKey="websocket:parent-1">
        <ThreadToastViewport />
        <ThreadComposer
          onSend={onSend}
          onStop={vi.fn()}
          onSpawnBackground={onSpawnBackground}
          onBackgroundTurn={onBackgroundTurn}
          isStreaming={false}
          autoFocus={false}
        />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("composer-background-turn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("composer-background-send")).not.toBeInTheDocument();

    // Typing plain text reveals the clean unobtrusive background-send affordance & enables Alt+Enter!
    fireEvent.change(input, { target: { value: "Run full benchmark suite" } });
    expect(screen.getByTestId("composer-background-send")).toBeVisible();
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    await waitFor(() => expect(onSpawnBackground).toHaveBeenLastCalledWith("Run full benchmark suite", undefined));
    await waitFor(() => expect(input).toHaveValue(""));
    expect(onSend).not.toHaveBeenCalled();

    // Clicking the background-send button also dispatches and clears draft immediately.
    fireEvent.change(input, { target: { value: "Check nightly logs" } });
    await user.click(screen.getByTestId("composer-background-send"));
    await waitFor(() => expect(onSpawnBackground).toHaveBeenLastCalledWith("Check nightly logs", undefined));
    await waitFor(() => expect(input).toHaveValue(""));

    // Slash commands do not offer background send.
    fireEvent.change(input, { target: { value: "/compact" } });
    expect(screen.queryByTestId("composer-background-send")).not.toBeInTheDocument();
  });

  it("dispatches Alt+Enter to background even while streaming and never falls through to foreground queue", async () => {
    const onSpawnBackground = vi.fn().mockResolvedValue(true);
    const onSend = vi.fn(() => true);

    const view = render(
      <ToastProvider scopeKey="websocket:parent-1">
        <ThreadToastViewport />
        <ThreadComposer
          onSend={onSend}
          onStop={vi.fn()}
          onSpawnBackground={onSpawnBackground}
          isStreaming
          autoFocus={false}
        />
      </ToastProvider>,
    );

    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "Profile memory usage in parallel" } });
    fireEvent.keyDown(input, { key: "Enter", altKey: true });

    await waitFor(() => expect(onSpawnBackground).toHaveBeenCalledWith("Profile memory usage in parallel", undefined));
    await waitFor(() => expect(input).toHaveValue(""));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();

    // Without async-jobs capability (onSpawnBackground omitted), Alt+Enter must NOT fall through to queue or foreground send!
    view.rerender(
      <ToastProvider scopeKey="websocket:parent-1">
        <ThreadToastViewport />
        <ThreadComposer
          onSend={onSend}
          onStop={vi.fn()}
          isStreaming
          autoFocus={false}
        />
      </ToastProvider>,
    );
    fireEvent.change(input, { target: { value: "Stay in draft on Alt+Enter" } });
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    expect(input).toHaveValue("Stay in draft on Alt+Enter");
  });

  it("keeps mobile inline thread background and primary buttons in a single horizontal row with widened textarea end padding", () => {
    const onSpawnBackground = vi.fn().mockResolvedValue(true);
    const onBackgroundTurn = vi.fn().mockResolvedValue(true);

    const view = render(
      <ToastProvider scopeKey="websocket:parent-1">
        <ThreadToastViewport />
        <ThreadComposer
          onSend={vi.fn()}
          onStop={vi.fn()}
          onSpawnBackground={onSpawnBackground}
          onBackgroundTurn={onBackgroundTurn}
          narrow
          isStreaming={false}
          autoFocus={false}
        />
      </ToastProvider>,
    );

    const input = screen.getByLabelText("Message input");
    expect(input).toHaveClass("pe-[2.5rem]");
    expect(input).not.toHaveClass("pe-[5.25rem]");

    fireEvent.change(input, { target: { value: "Quick background check" } });
    const row = screen.getByTestId("composer-primary-action-row");
    expect(row).toHaveClass("flex", "items-center");
    expect(within(row).getByTestId("composer-background-send")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Send message" })).toBeInTheDocument();
    expect(input).toHaveClass("pe-[5.25rem]");

    view.rerender(
      <ToastProvider scopeKey="websocket:parent-1">
        <ThreadToastViewport />
        <ThreadComposer
          onSend={vi.fn()}
          onStop={vi.fn()}
          onSpawnBackground={onSpawnBackground}
          onBackgroundTurn={onBackgroundTurn}
          narrow
          isStreaming
          autoFocus={false}
        />
      </ToastProvider>,
    );
    const streamingRow = screen.getByTestId("composer-primary-action-row");
    expect(within(streamingRow).getByTestId("composer-background-turn")).toBeInTheDocument();
    expect(input).toHaveClass("pe-[5.25rem]");
  });

  it("uploads data_url attachments on NanobotClient.spawnSubagentTask and preserves draft on upload failure", async () => {
    const sockets: Array<{
      readyState: number;
      sent: string[];
      onopen: (() => void) | null;
      onmessage: ((event: { data: string }) => void) | null;
      onclose: ((event: { code: number }) => void) | null;
      onerror: (() => void) | null;
      send: (data: string) => void;
      close: () => void;
    }> = [];
    const socketFactory = () => {
      const sock = {
        readyState: 1,
        sent: [] as string[],
        onopen: null as (() => void) | null,
        onmessage: null as ((event: { data: string }) => void) | null,
        onclose: null as ((event: { code: number }) => void) | null,
        onerror: null as (() => void) | null,
        send(data: string) {
          this.sent.push(data);
        },
        close() {
          this.readyState = 3;
        },
      };
      sockets.push(sock);
      return sock as unknown as WebSocket;
    };

    const wsClient = new NanobotClient({
      url: "ws://127.0.0.1:18790/ws",
      reconnect: false,
      socketFactory,
    });
    wsClient.connect();
    const sock = sockets[0]!;
    sock.onopen?.();
    sock.onmessage?.({
      data: JSON.stringify({
        event: "ready",
        chat_id: "p1",
        client_id: "c1",
        upload: { path: "/api/attachments", token: "up-tok" },
      }),
    });

    const spawnedTask = makeTask({ task_id: "t-upload", state: "queued", revision: 1 });
    const mutationSpy = vi.spyOn(wsClient, "requestMutation").mockResolvedValueOnce({ task: spawnedTask });
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ reference: "att-ref-1" }));

    const result = await wsClient.spawnSubagentTask("websocket:p1", {
      content: "Inspect this screenshot",
      media: [
        { data_url: "data:image/png;base64,iVBORw0KGgo=", name: "screen.png" },
        { path: "/repo/notes.txt", name: "notes.txt" },
      ],
      model_preset: "default",
    });

    expect(result).toEqual(spawnedTask);
    expect(fetch).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: "/api/attachments" }),
      expect.objectContaining({ method: "POST" }),
    );
    expect(mutationSpy).toHaveBeenCalledWith(
      "subagent.spawn",
      {
        session_key: "websocket:p1",
        content: "Inspect this screenshot",
        media: [
          { reference: "att-ref-1", name: "screen.png" },
          { path: "/repo/notes.txt", name: "notes.txt" },
        ],
        model_preset: "default",
      },
      20_000,
    );

    // Upload failure rejects cleanly without invoking subagent.spawn.
    mutationSpy.mockClear();
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ error: "Upload rejected" }, 400));
    await expect(wsClient.spawnSubagentTask("websocket:p1", {
      content: "Should fail upload",
      media: [{ data_url: "data:image/png;base64,iVBORw0KGgo=", name: "bad.png" }],
    })).rejects.toThrow("Attachment upload failed (400)");
    expect(mutationSpy).not.toHaveBeenCalled();
    wsClient.close();
  });

  it("wires spawn, background_turn, and answer endpoint mutations with strict validation", async () => {
    const task = makeTask({ task_id: "t-new", state: "queued", revision: 1 });
    const transport = { requestMutation: vi.fn() };

    transport.requestMutation.mockResolvedValueOnce({ task });
    expect(await spawnSubagentTask(transport, "websocket:p1", {
      content: "Analyze logs",
      model_preset: "fast",
    })).toEqual(task);
    expect(transport.requestMutation).toHaveBeenLastCalledWith(
      "subagent.spawn",
      { session_key: "websocket:p1", content: "Analyze logs", model_preset: "fast" },
      20_000,
    );

    transport.requestMutation.mockResolvedValueOnce({ task });
    expect(await backgroundActiveTurn(transport, "websocket:p1", "turn-9")).toEqual(task);
    expect(transport.requestMutation).toHaveBeenLastCalledWith(
      "subagent.background_turn",
      { session_key: "websocket:p1", turn_id: "turn-9" },
      20_000,
    );

    transport.requestMutation.mockResolvedValueOnce({ task: { ...task, state: "running", revision: 2 } });
    expect(await answerSubagentTask(transport, "websocket:p1", "t-new", "q-1", "Yes")).toMatchObject({
      task_id: "t-new",
      state: "running",
      revision: 2,
    });
    expect(transport.requestMutation).toHaveBeenLastCalledWith(
      "subagent.answer",
      { session_key: "websocket:p1", task_id: "t-new", question_id: "q-1", reply: "Yes" },
      20_000,
    );
  });

  it("prioritizes waiting_input above recovery and running in useActiveDialogues and ActiveDialoguesPanel", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const dialogueHandlers = new Set<(rows: ActiveDialogueRow[]) => void>();
    const statusCallbacks = new Set<(status: "open" | "closed") => void>();
    const mockClient = {
      onTaskNotice: () => () => {},
      onStatus: (fn: (status: "open" | "closed") => void) => {
        statusCallbacks.add(fn);
        return () => { statusCallbacks.delete(fn); };
      },
      onActiveDialogues: (fn: (rows: ActiveDialogueRow[]) => void) => {
        dialogueHandlers.add(fn);
        return () => { dialogueHandlers.delete(fn); };
      },
      requestActiveDialogues: vi.fn(),
      updateActiveDialogue: vi.fn(),
      sessionKeyForChat: (id: string) => `websocket:${id}`,
    };

    const generalProject = { id: "general", key: "", name: "", path: "", isGeneral: true };
    const catalog = new Map([
      ["websocket:a", { session: { key: "websocket:a", channel: "websocket", chatId: "a", createdAt: "", updatedAt: "", preview: "" }, title: "Needs decision chat", project: generalProject }],
      ["websocket:b", { session: { key: "websocket:b", channel: "websocket", chatId: "b", createdAt: "", updatedAt: "", preview: "" }, title: "Recovery chat", project: generalProject }],
      ["websocket:c", { session: { key: "websocket:c", channel: "websocket", chatId: "c", createdAt: "", updatedAt: "", preview: "" }, title: "Running chat", project: generalProject }],
    ]);

    const { result } = renderHook(() => {
      const feed = useDialogueFeed(mockClient);
      return useActiveDialogues(mockClient, {
        catalog,
        temporary: [],
        feed,
        updatedChatIds: new Set(),
        visible: new Set(),
        deleting: new Set(),
        archived: new Set(),
      });
    });

    act(() => {
      for (const fn of dialogueHandlers) {
        fn([
          {
            key: "websocket:a",
            sequence: 1,
            viewed_until_ms: 0,
            active_until_ms: 0,
            queued: false,
            unread: false,
            running: true,
            recovery: true,
            pinned: false,
            waiting_input: true,
          },
          {
            key: "websocket:b",
            sequence: 2,
            viewed_until_ms: 0,
            active_until_ms: 0,
            queued: false,
            unread: false,
            running: true,
            recovery: true,
            pinned: false,
          },
          {
            key: "websocket:c",
            sequence: 3,
            viewed_until_ms: 0,
            active_until_ms: 0,
            queued: false,
            unread: false,
            running: true,
            recovery: false,
            pinned: false,
          },
        ]);
      }
    });

    expect(result.current.map((row) => [row.key, row.reason])).toEqual([
      ["websocket:a", "waiting_input"],
      ["websocket:b", "recovery"],
      ["websocket:c", "running"],
    ]);

    // Verify ActiveDialoguesPanel renders warm amber waiting_input icon & places Needs decision first in status groups!
    vi.stubGlobal("innerWidth", 1440);
    render(
      <ActiveDialoguesPanel
        items={result.current}
        mobile={false}
        onSelectSession={vi.fn()}
      />,
    );

    const panel = screen.getByRole("region", { name: "Active topics" });
    const rowA = within(panel).getByRole("button", { name: /Needs decision chat/ });
    expect(within(rowA).getByRole("img", { name: "Needs decision" })).toBeVisible();

    await user.click(screen.getByTestId("active-dialogues-group-trigger"));
    await user.click(within(screen.getByTestId("active-dialogues-group-menu")).getByRole("menuitemradio", { name: "Status" }));

    const groupButtons = within(within(panel).getByRole("list")).getAllByRole("button");
    expect(groupButtons.map((btn) => btn.textContent?.trim())).toEqual([
      "Needs decision1",
      "Needs attention1",
      "Running1",
    ]);
  });

  it("hides empty SubagentTaskDock beneath open SubagentDecisionCard when only waiting tasks exist, and keeps dock visible when another task is running", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const waitingTask = makeTask({
      task_id: "task-wait",
      state: "waiting_input",
      revision: 2,
      stop_reason: "ask_user",
      pending_question: makeQuestion({ id: "q-wait" }),
    });
    const runningTask = makeTask({
      task_id: "task-run",
      session_key: "websocket:task-run",
      title: "Run nightly tests",
      state: "running",
      revision: 1,
    });
    let tasks: SubagentTaskSnapshot[] = [waitingTask];
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).endsWith("/subagents")) return jsonResponse({ tasks });
      return jsonResponse({ events: [], page: { has_more_before: false, user_message_offset: 0 } });
    });

    render(<Harness />);
    const card = await screen.findByTestId("subagent-decision-card");
    expect(card).toBeVisible();
    // Only waiting tasks exist and the decision card is open -> dock stub stays hidden.
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();

    // Minimizing the decision card restores the dock with the warm amber waiting pill.
    await user.click(within(card).getByTestId("subagent-decision-collapse"));
    expect(screen.queryByTestId("subagent-decision-card")).not.toBeInTheDocument();
    expect(screen.getByTestId("subagent-dock-waiting")).toHaveTextContent("Needs decision: 1");

    // Re-opening the decision card from the dock hides the empty dock again.
    await user.click(screen.getByTestId("subagent-task-dock-trigger"));
    await user.click(await screen.findByRole("button", { name: /^Compare vendor quotes/ }));
    expect(await screen.findByTestId("subagent-decision-card")).toBeVisible();
    await waitFor(() => expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument());

    // When a running task arrives alongside the open decision card, the dock reappears showing Running: 1.
    tasks = [waitingTask, runningTask];
    act(() => {
      for (const listener of sessionListeners) listener("parent-1", "subagents");
    });
    expect(await screen.findByTestId("subagent-dock-live")).toHaveTextContent("Running: 1");
    expect(screen.getByTestId("subagent-decision-card")).toBeVisible();
  });

  it("localizes background_handoff_task_id assistant messages across live delivery and persisted history reload", async () => {
    const events: ThreadProjectionEvent[] = [
      {
        event: "user_message",
        chat_id: "parent-1",
        turn_id: "turn-bg",
        turn_seq: 1,
        starts_turn: true,
        text: "Audit the full repository",
      },
      {
        event: "message",
        chat_id: "parent-1",
        turn_id: "turn-bg",
        turn_seq: 2,
        text: "Moved to background; I'll report back here when done.",
        background_handoff_task_id: "task-bg-1",
      },
      {
        event: "message",
        chat_id: "parent-1",
        turn_id: "turn-plain",
        turn_seq: 1,
        text: "Plain server answer without handoff metadata.",
      },
    ];

    // Invalid non-string background_handoff_task_id is rejected by history parser.
    expect(() => parseWebuiThreadPayload({
      schemaVersion: 3,
      projection: "events",
      events: [{
        event: "message",
        chat_id: "parent-1",
        text: "Bad handoff",
        background_handoff_task_id: 123,
      }],
      page: { has_more_before: false, user_message_offset: 0 },
    })).toThrow(/Invalid WebUI thread projection event/);

    await loadLocaleResources("zh-CN");
    await i18n.changeLanguage("zh-CN");

    for (const source of ["live", "persisted"] as const) {
      const transcript = new ThreadTranscript();
      if (source === "live") {
        events.forEach((ev, idx) => transcript.project(ev, { createId: () => `live-${idx}`, now: 1_800_000_000_000 }));
      } else {
        const parsed = parseWebuiThreadPayload({
          schemaVersion: 3,
          projection: "events",
          events,
          completed_turn_ids: ["turn-bg", "turn-plain"],
          page: { has_more_before: false, user_message_offset: 0 },
        });
        expect(transcript.accept(parsed, transcript.begin("initial"))).toBe(true);
      }

      const projected = projectWebuiThreadMessages(transcript.messages);
      const handoff = projected.find((m) => m.backgroundHandoffTaskId === "task-bg-1")!;
      const plain = projected.find((m) => m.turnId === "turn-plain")!;
      expect(handoff, source).toBeDefined();
      expect(historyContentSnapshot(projected, null).messages.some((m) => m.backgroundHandoffTaskId === "task-bg-1")).toBe(true);

      const copySpy = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(true);
      const view = render(
        <TooltipProvider>
          <div>
            <MessageBubble message={handoff} />
            <MessageCopyButton message={handoff} />
            <MessageBubble message={plain} />
          </div>
        </TooltipProvider>,
      );
      expect(screen.getByText("已转入后台继续处理，完成后在此汇报。"), source).toBeVisible();
      expect(screen.queryByText("Moved to background; I'll report back here when done.")).not.toBeInTheDocument();
      expect(screen.getByText("Plain server answer without handoff metadata."), source).toBeVisible();

      fireEvent.click(screen.getByRole("button", { name: "复制" }));
      await waitFor(() => expect(copySpy).toHaveBeenCalledWith("已转入后台继续处理，完成后在此汇报。"));

      await act(async () => {
        await i18n.changeLanguage("en");
      });
      expect(screen.getByText("Moved to background; I'll report back here when done."), source).toBeVisible();

      await act(async () => {
        await i18n.changeLanguage("zh-CN");
      });
      view.unmount();
      copySpy.mockRestore();
    }
  });

  it("unlocks single nonBlockingSend composer during streaming without queued guidance or extra background buttons, while keeping default nonBlockingSend=false untouched", async () => {
    const onSend = vi.fn(() => true);

    // nonBlockingSend={true}: Enter while streaming sends immediately as a fresh turn without continueActiveTurn or queued preview.
    const view = render(
      <ToastProvider scopeKey="websocket:parent-1">
        <ThreadToastViewport />
        <ThreadComposer
          onSend={onSend}
          onStop={vi.fn()}
          nonBlockingSend
          narrow
          isStreaming
          autoFocus={false}
        />
      </ToastProvider>,
    );

    const input = screen.getByLabelText("Message input");
    expect(screen.queryByTestId("composer-background-turn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("composer-background-send")).not.toBeInTheDocument();
    expect(input).toHaveClass("pe-[2.5rem]");
    expect(input).not.toHaveClass("pe-[5.25rem]");

    fireEvent.change(input, { target: { value: "Follow-up independent question B" } });
    expect(screen.queryByTestId("composer-background-send")).not.toBeInTheDocument();
    expect(input).toHaveClass("pe-[2.5rem]");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenLastCalledWith("Follow-up independent question B", undefined, undefined);
    expect(screen.queryByRole("group", { name: "Waiting to send" })).not.toBeInTheDocument();
    expect(input).toHaveValue("");

    // Default nonBlockingSend={false}: preserves queued-guidance behavior 100% untouched.
    onSend.mockClear();
    view.rerender(
      <ToastProvider scopeKey="websocket:parent-1">
        <ThreadToastViewport />
        <ThreadComposer
          onSend={onSend}
          onStop={vi.fn()}
          isStreaming
          autoFocus={false}
        />
      </ToastProvider>,
    );

    fireEvent.change(input, { target: { value: "Queued guidance prompt" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Waiting to send" })).toBeVisible();
    expect(screen.queryByTestId("queued-prompt-background")).not.toBeInTheDocument();
  });

  it("projects inline_turn tasks in-place directly under User A above User B across running, waiting_input, done, error, and cancelled states without fake handoff text", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    const onJumpToTurn = vi.fn();
    let tasks: SubagentTaskSnapshot[] = [
      makeTask({
        task_id: "task-inline-a",
        session_key: "websocket:task-inline-a",
        title: "Investigate flaky test",
        origin_turn_id: "turn-A",
        delivery_mode: "inline_turn",
        state: "running",
        revision: 1,
        elapsed_seconds: 12,
      }),
    ];
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/subagents")) return jsonResponse({ tasks });
      if (url.includes("/webui-thread")) {
        return jsonResponse({
          schemaVersion: 3,
          sessionKey: "websocket:task-inline-a",
          projection: "events",
          revision: "rev-1",
          events: [],
          page: { has_more_before: false, user_message_offset: 0 },
        });
      }
      return jsonResponse({}, 404);
    });

    const baseMessages: UIMessage[] = [
      { id: "msg-user-a", role: "user", turnId: "turn-A", content: "Question A about flaky test", createdAt: 100_000 },
      { id: "msg-user-b", role: "user", turnId: "turn-B", content: "Question B unrelated quick ask", createdAt: 105_000 },
      { id: "msg-asst-b", role: "assistant", turnId: "turn-B", content: "Immediate Answer B", answerClosed: true, createdAt: 106_000 },
    ];

    const view = render(
      <Harness
        messages={baseMessages}
        nonBlockingSend
        onJumpToTurn={onJumpToTurn}
      />,
    );

    // 1. Running state renders calm inline status directly under User A and strictly above User B.
    const runningRow = await screen.findByTestId("inline-subagent-status");
    expect(runningRow).toHaveAttribute("data-task-state", "running");
    expect(runningRow).toHaveTextContent("Working on this…");
    expect(runningRow).toHaveTextContent("12s");
    expect(screen.queryByText(/Moved to background/)).not.toBeInTheDocument();

    const userAEl = screen.getByText("Question A about flaky test");
    const userBEl = screen.getByText("Question B unrelated quick ask");
    expect(userAEl.compareDocumentPosition(runningRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(runningRow.compareDocumentPosition(userBEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Clicking View steps opens the trace drawer.
    await user.click(within(runningRow).getByTestId("inline-subagent-view-steps"));
    expect(await screen.findByRole("complementary", { name: "Investigate flaky test" })).toBeVisible();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Investigate flaky test" })).not.toBeInTheDocument());

    // Clicking the inline_turn task in SubagentTaskDock jumps to Question A, and secondary View steps opens drawer.
    await user.click(screen.getByTestId("subagent-task-dock-trigger"));
    await user.click(await screen.findByRole("button", { name: /^Investigate flaky test/ }));
    expect(onJumpToTurn).toHaveBeenCalledWith("turn-A");

    // 2. waiting_input renders warm-amber inline prompt with Decide now action.
    const mainInput = screen.getByLabelText("Message input");
    fireEvent.focus(mainInput);
    fireEvent.change(mainInput, { target: { value: "Typing another thought" } });

    tasks = [
      makeTask({
        task_id: "task-inline-a",
        session_key: "websocket:task-inline-a",
        title: "Investigate flaky test",
        origin_turn_id: "turn-A",
        delivery_mode: "inline_turn",
        state: "waiting_input",
        revision: 2,
        stop_reason: "ask_user",
        pending_question: makeQuestion({
          id: "q-inline",
          situation: "Both sqlite and memory adapters fail under parallel writes.",
          background: "Fixing flaky CI test reported in Question A.",
          assessment: "Should I patch sqlite locking first or both adapters together?",
          option_details: [
            { label: "Patch sqlite first", tradeoff: "Minimal diff, unblocks CI fastest", recommended: true },
            { label: "Patch both adapters", tradeoff: "Larger change but fixes both paths", recommended: false },
          ],
        }),
      }),
    ];
    act(() => {
      for (const listener of sessionListeners) listener("parent-1", "subagents");
    });

    await waitFor(() => {
      expect(screen.getByTestId("inline-subagent-status")).toHaveAttribute("data-task-state", "waiting_input");
    });
    const waitingRow = screen.getByTestId("inline-subagent-status");
    expect(waitingRow).toHaveTextContent("Needs your decision");
    expect(screen.queryByTestId("subagent-decision-card")).not.toBeInTheDocument();

    await user.click(within(waitingRow).getByTestId("inline-subagent-answer-now"));
    const decisionCard = await screen.findByTestId("subagent-decision-card");
    expect(within(decisionCard).getByTestId("subagent-decision-situation")).toHaveTextContent("Both sqlite and memory adapters fail");
    expect(within(decisionCard).getByTestId("subagent-decision-background")).toHaveTextContent("Fixing flaky CI test");
    expect(within(decisionCard).getByTestId("subagent-decision-question")).toHaveTextContent("Should I patch sqlite locking first");
    expect(within(decisionCard).getByTestId("subagent-decision-recommended")).toHaveTextContent("Recommended");
    expect(within(decisionCard).getAllByTestId("subagent-decision-tradeoff")[0]).toHaveTextContent("Minimal diff, unblocks CI fastest");
    expect(screen.queryByTestId("subagent-task-dock")).not.toBeInTheDocument();

    // Clicking Jump to question in Decision Card header jumps to turn-A.
    onJumpToTurn.mockClear();
    await user.click(within(decisionCard).getByTestId("subagent-decision-jump"));
    expect(onJumpToTurn).toHaveBeenCalledWith("turn-A");

    // 3. Done state replaces the status row with a real full Markdown assistant answer right under User A above User B!
    tasks = [
      makeTask({
        task_id: "task-inline-a",
        session_key: "websocket:task-inline-a",
        title: "Investigate flaky test",
        origin_turn_id: "turn-A",
        delivery_mode: "inline_turn",
        state: "done",
        revision: 3,
        completed_at: 118,
        elapsed_seconds: 18,
        result: "Root cause was **WAL lock contention** in `sqlite_store.py`.",
      }),
    ];
    act(() => {
      for (const listener of sessionListeners) listener("parent-1", "subagents");
    });

    await waitFor(() => expect(screen.queryByTestId("inline-subagent-status")).not.toBeInTheDocument());
    const boldText = await screen.findByText("WAL lock contention");
    expect(boldText.tagName).toBe("STRONG");
    expect(boldText.closest("[data-assistant-selectable='true']")).toBeInTheDocument();
    expect(userAEl.compareDocumentPosition(boldText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(boldText.compareDocumentPosition(userBEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Dock briefly displays non-intrusive completion jump hint for finished inline_turn task.
    expect(screen.getByTestId("subagent-dock-completed")).toHaveTextContent("Completed: 1");

    // 4. Reloaded persisted history with an existing normal foreground answer for turn-A must NOT duplicate!
    view.rerender(
      <Harness
        messages={[
          baseMessages[0],
          {
            id: "persisted-asst-a",
            role: "assistant",
            turnId: "turn-A",
            content: "Root cause was **WAL lock contention** in `sqlite_store.py`.",
            answerClosed: true,
            createdAt: 118_000,
          },
          baseMessages[1],
          baseMessages[2],
        ]}
        nonBlockingSend
        onJumpToTurn={onJumpToTurn}
      />,
    );
    expect(screen.getAllByText("WAL lock contention")).toHaveLength(1);

    // 5. Error and cancelled states render cleanly inline under their origin user message.
    tasks = [
      makeTask({
        task_id: "task-inline-err",
        session_key: "websocket:task-inline-err",
        title: "Broken check",
        origin_turn_id: "turn-err",
        delivery_mode: "inline_turn",
        state: "error",
        revision: 2,
        error: "Remote host timed out",
      }),
      makeTask({
        task_id: "task-inline-cancel",
        session_key: "websocket:task-inline-cancel",
        title: "Stopped check",
        origin_turn_id: "turn-cancel",
        delivery_mode: "inline_turn",
        state: "cancelled",
        revision: 2,
      }),
    ];
    act(() => {
      for (const listener of sessionListeners) listener("parent-1", "subagents");
    });
    view.rerender(
      <Harness
        messages={[
          { id: "u-err", role: "user", turnId: "turn-err", content: "Run check 1", createdAt: 120_000 },
          { id: "u-cancel", role: "user", turnId: "turn-cancel", content: "Run check 2", createdAt: 121_000 },
        ]}
        nonBlockingSend
      />,
    );
    const statuses = await screen.findAllByTestId("inline-subagent-status");
    expect(statuses).toHaveLength(2);
    expect(statuses[0]).toHaveTextContent("Remote host timed out");
    expect(statuses[1]).toHaveTextContent("Cancelled");
  });

  it("renders 4-part SubagentDecisionCard labels in zh-CN while preserving backward compatibility with legacy questions", async () => {
    await loadLocaleResources("zh-CN");
    await i18n.changeLanguage("zh-CN");

    const tasks: SubagentTaskSnapshot[] = [
      makeTask({
        task_id: "task-zh",
        session_key: "websocket:task-zh",
        title: "迁移支付模块",
        origin_turn_id: "turn-zh",
        delivery_mode: "inline_turn",
        state: "waiting_input",
        revision: 2,
        stop_reason: "ask_user",
        pending_question: makeQuestion({
          id: "q-zh",
          situation: "目标目录中不存在 billing.ts，现有计费代码在 payments.ts。",
          background: "按你的要求给账单导出增加重试机制。",
          assessment: "直接改 payments.ts，还是新建 billing.ts？",
          option_details: [
            { label: "直接改 payments.ts", tradeoff: "改动最小，与现有逻辑一致", recommended: true },
            { label: "新建 billing.ts", tradeoff: "拆出新模块，调用方需要同步调整", recommended: false },
          ],
        }),
      }),
    ];
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).endsWith("/subagents")) return jsonResponse({ tasks });
      return jsonResponse({ events: [], page: { has_more_before: false, user_message_offset: 0 } });
    });

    render(<Harness />);
    const card = await screen.findByTestId("subagent-decision-card");
    expect(within(card).getByText("当前卡点")).toBeVisible();
    expect(within(card).getByText("原定目标")).toBeVisible();
    expect(within(card).getByText("需要拍板")).toBeVisible();
    expect(within(card).getByTestId("subagent-decision-recommended")).toHaveTextContent("推荐");
    expect(within(card).getByText("改动最小，与现有逻辑一致")).toBeVisible();
  });
});
