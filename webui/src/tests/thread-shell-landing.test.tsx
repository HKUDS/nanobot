import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, Profiler } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadShell } from "@/components/thread/ThreadShell";
import * as display from "@/lib/thread-display-projection";
import * as windows from "@/application/viewport/history-window";
import { ThreadMessageCache } from "@/lib/thread-message-cache";
import { ToastProvider } from "@/components/ui/toast";
import { useSessions } from "@/hooks/useSessions";
import { makeClient, wrap, expectSendMessageWithTurn, session, resetThreadSubtest, setupThreadShell, findSideActions } from "./thread-shell-fixtures";
import { transcriptFromSimpleMessages, httpJson, streamedThreadPayload } from "./thread-shell-payloads";
import { settingsWithFastPreset, optionsSettings } from "./thread-shell-settings";
import { PromptRail } from "@/components/thread/PromptRail";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ThreadCameraController } from "@/components/thread/thread-camera";
import { canonicalThreadPayload } from "./thread-test-payload";
import { ClientProvider } from "@/providers/ClientProvider";
import type { WebuiThreadPersistedPayload } from "@/lib/types";
import { createStreamClient } from "./stream-client";

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("hides project picker on first submit and sends first prompt only after selected preset takes effect", async () => {
    {
      const client = makeClient();
      const scope = { project_path: "/srv/alpha", access_mode: "restricted" as const };
      let finishCreate!: (id: string | null) => void;
      const onCreateChat = vi.fn(() => new Promise<string | null>(resolve => { finishCreate = resolve; }));
      const shell = (id: string | null) => wrap(client, <ThreadShell
        session={id ? { ...session(id), projectLocked: false } : null} title="nanobot"
        onToggleSidebar={() => {}} onCreateChat={onCreateChat} workspaceScope={scope}
        workspaceDefaultScope={scope} onWorkspaceScopeChange={vi.fn()} />);
      const view = render(shell(null));
      const picker = () => screen.queryByRole("button", { name: "Switch directory" });
      expect(picker()).toBeEnabled();
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "start for real" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onCreateChat).toHaveBeenCalledWith(scope, "start for real", null, expect.any(Function));
      expect(picker()).not.toBeInTheDocument();

      await act(async () => { finishCreate(null); });
      expect(picker()).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await act(async () => { finishCreate("chat-new"); });
      view.rerender(shell("chat-new"));
      await screen.findByText("start for real");
      expect(picker()).not.toBeInTheDocument();
      await act(async () => { view.rerender(shell("another-draft")); });
      expect(picker()).toBeEnabled();
      await resetThreadSubtest();
    }

    const client = makeClient();
    const settings = settingsWithFastPreset();
    settings.model_call_order = ["fast"];
    let allocations = 0;
    client.newChat.mockImplementation(async () => `draft-${++allocations}`);
    client.sendSystemCommand.mockResolvedValueOnce({ text: "Preset unavailable" });
    function Chat() {
      const { createChat, sessions } = useSessions();
      const current = sessions[0] ?? null;
      return <ThreadShell session={current} title="New chat" onToggleSidebar={() => {}} settingsSnapshot={settings}
        onCreateChat={(scope, _message, preset) => createChat(scope, preset)} />;
    }
    render(wrap(client, <Chat />), { wrapper: ToastProvider });
    await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveFocus());
    fireEvent.click(await screen.findByRole("button", { name: "Default" }));
    fireEvent.click(await screen.findByRole("option", { name: /^fast\b/i }));
    expect(await within(screen.getByTestId("thread-welcome-layout")).findByText("fast")).toBeInTheDocument();
    expect(client.sendSystemCommand).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "use the selected model" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Preset unavailable");
    expect(screen.getByLabelText("Message input")).toHaveValue("use the selected model");
    expect(client.sendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expectSendMessageWithTurn(client, "draft-1", "use the selected model"));
    expect(client.newChat).toHaveBeenCalledTimes(1);
    fireEvent.focus(await screen.findByLabelText("fast"));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("fast gpt-5.5 OpenAI Codex");
    fireEvent.blur(screen.getByLabelText("fast"));
    expect(screen.queryByText("Default")).not.toBeInTheDocument();
  });

  it("binds pending landing messages to their created chat and consumes automation first messages", async () => {
    {
      const client = makeClient();
      let resolveCreate: ((chatId: string) => void) | null = null;
      const onCreateChat = vi.fn(() => new Promise<string>((resolve) => { resolveCreate = resolve; }));
      const { rerender } = render(wrap(client, <ThreadShell session={null} title="nanobot" onToggleSidebar={() => {}} onCreateChat={onCreateChat} />));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "must not leak" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(onCreateChat).toHaveBeenCalledTimes(1));
      await act(async () => {
        rerender(wrap(client, <ThreadShell session={session("existing-chat")} title="Existing chat" onToggleSidebar={() => {}} onCreateChat={onCreateChat} />));
      });
      await act(async () => { resolveCreate?.("chat-new"); });
      expect(client.sendMessage).not.toHaveBeenCalled();
      await act(async () => {
        rerender(wrap(client, <ThreadShell session={session("chat-new")} title="New chat" onToggleSidebar={() => {}} onCreateChat={onCreateChat} />));
      });
      await waitFor(() => expectSendMessageWithTurn(client, "chat-new", "must not leak"));
      await resetThreadSubtest();
    }

    const client = makeClient();
    const consumed = vi.fn();
    const pendingFirstMessage = {
      id: "automation-first-message",
      chatId: "chat-new",
      content: "Every weekday at 9, summarize open pull requests",
      options: { intent: "create_automation" as const },
    };
    render(wrap(client, (
      <StrictMode>
        <ThreadShell session={session("chat-new")} title="New automation chat" onToggleSidebar={() => {}}
          pendingFirstMessage={pendingFirstMessage} onPendingFirstMessageConsumed={consumed} />
      </StrictMode>
    )));
    await waitFor(() => expectSendMessageWithTurn(client, "chat-new", pendingFirstMessage.content));
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(consumed).toHaveBeenCalledOnce();
    expect(consumed).toHaveBeenCalledWith(pendingFirstMessage.id);
    expect(client.sendMessage).toHaveBeenCalledWith(
      "chat-new", pendingFirstMessage.content, undefined, expect.objectContaining({ intent: "create_automation" }),
    );
  });

  it("keeps first landing messages and explicit /model results visible across empty or stale initial history", async () => {
    {
      const client = makeClient();
      const onCreateChat = vi.fn().mockResolvedValue("chat-new");
      vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })));
      const { rerender } = render(wrap(client, <ThreadShell session={null} title="nanobot" onToggleSidebar={() => {}} onCreateChat={onCreateChat} />));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "first message should stay" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(onCreateChat).toHaveBeenCalledTimes(1));
      await act(async () => {
        rerender(wrap(client, <ThreadShell session={session("chat-new")} title="Chat chat-new" onToggleSidebar={() => {}} onCreateChat={onCreateChat} />));
      });
      await waitFor(() => expectSendMessageWithTurn(client, "chat-new", "first message should stay"));
      await waitFor(() => expect(screen.getByText("first message should stay")).toBeInTheDocument());
      expect(screen.getByTestId("thread-composer-motion").closest("[data-layout]")).toHaveAttribute("data-layout", "thread");
      await resetThreadSubtest();
    }

    const client = makeClient();
    const onCreateChat = vi.fn().mockResolvedValue("chat-new");
    let resolveThread: ((value: { ok: boolean; status: number; json: () => Promise<unknown> }) => void) | null = null;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Achat-new/webui-thread")) {
        return new Promise((resolve) => { resolveThread = resolve; });
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    }));
    const { rerender } = render(wrap(client, <ThreadShell session={null} title="nanobot" onToggleSidebar={() => {}} onCreateChat={onCreateChat} />));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/model" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(onCreateChat).toHaveBeenCalledTimes(1));
    await act(async () => {
      rerender(wrap(client, <ThreadShell session={session("chat-new")} title="Chat chat-new" onToggleSidebar={() => {}} onCreateChat={onCreateChat} />));
    });
    await waitFor(() => expectSendMessageWithTurn(client, "chat-new", "/model"));
    const turnId = client.sendMessage.mock.calls.at(-1)?.[3]?.turnId;
    await act(async () => {
      client._emitChat("chat-new", {
        event: "message", chat_id: "chat-new", turn_id: turnId, turn_seq: 2,
        text: "- Current model: `Ring-2.6-1T`", side_channel: true, render_as: "text",
      });
      client._emitChat("chat-new", {
        event: "message", chat_id: "chat-new", text: "This unrelated reply stays visible.",
      });
    });
    const modelResult = "- Current model: `Ring-2.6-1T`";
    expect(screen.getByText("/model")).toBeInTheDocument();
    expect(screen.getByText(modelResult)).toBeInTheDocument();
    expect(screen.getByText("This unrelated reply stays visible.")).toBeInTheDocument();
    await act(async () => {
      resolveThread?.(httpJson(transcriptFromSimpleMessages([{ role: "user", content: "/model", turnId }])));
    });
    await waitFor(() => {
      expect(screen.getByText("/model")).toBeInTheDocument();
      expect(screen.getByText(modelResult)).toBeInTheDocument();
      expect(screen.getByText("This unrelated reply stays visible.")).toBeInTheDocument();
    });
  });

  it("keeps empty regular/temporary landing focused on composer without leaking previous threads", async () => {
    for (const temporary of [false, true]) {
      render(wrap(makeClient(), <ThreadShell session={null} title="nanobot" temporaryChatEnabled={temporary} onToggleSidebar={() => {}} />));
      await act(async () => {});
      expect(within(screen.getByTestId("thread-empty-region")).getByRole("heading", {
        level: 1, name: temporary ? "Temporary chat" : "New topic",
      }), String(temporary)).toHaveClass("sr-only");
      if (temporary) {
        expect(screen.getByText(/Not saved to history or memory\. Ends on reload, close, or disconnection\./)).toBeVisible();
        expect(screen.getByText("Requests reach your provider; tool actions may leave changes.")).toBeVisible();
      }
      expect(screen.getByRole("textbox"), String(temporary)).toBeInTheDocument();
      await resetThreadSubtest();
    }

    const client = makeClient();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Achat-a/webui-thread")) {
        return httpJson(transcriptFromSimpleMessages([
          { role: "user", content: "old question" },
          { role: "assistant", content: "old answer" },
        ]));
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    const { rerender } = render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
    await waitFor(() => expect(screen.getByText("old answer")).toBeInTheDocument());
    await act(async () => {
      rerender(wrap(client, <ThreadShell session={session("chat-new")} title="Chat chat-new" onToggleSidebar={() => {}} />));
    });
    expect(screen.queryByText("old answer")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox")).toBeInTheDocument());
    const input = screen.getByRole("textbox");
    expect(input).toHaveAttribute("placeholder", "Type / for commands, @ for chats or apps, $ for skills");
    expect(input.className).toContain("min-h-[78px]");
    expect(screen.queryByText("old answer")).not.toBeInTheDocument();
  });

  it("clears previous thread while loading, replaces skeleton with empty hero when no visible rows remain, and keeps cached messages visible", async () => {
    {
      const client = makeClient();
      let resolveChatB: ((value: { ok: boolean; status: number; json: () => Promise<unknown> }) => void) | null = null;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("websocket%3Achat-a/webui-thread")) {
          return Promise.resolve(httpJson(transcriptFromSimpleMessages([{ role: "assistant", content: "from chat a" }])));
        }
        if (url.includes("websocket%3Achat-b/webui-thread")) {
          return new Promise((resolve) => { resolveChatB = resolve; });
        }
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      const { rerender } = render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("from chat a")).toBeInTheDocument());
      await act(async () => {
        rerender(wrap(client, <ThreadShell session={session("chat-b")} title="Chat chat-b" onToggleSidebar={() => {}} />));
      });
      expect(screen.queryByText("from chat a")).not.toBeInTheDocument();
      const loading = screen.getByRole("status", { name: "Loading conversation" });
      expect(loading).toHaveAttribute("aria-busy", "true");
      expect(loading.querySelector("[aria-hidden]")).not.toBeEmptyDOMElement();
      expect(screen.getByRole("textbox", { name: "Message input" })).toBeEnabled();
      const header = screen.getByTestId("thread-header");
      const composer = screen.getByTestId("thread-composer-motion");
      expect(composer.closest("[data-layout]")).toHaveAttribute("data-layout", "thread");
      await act(async () => {
        resolveChatB?.(httpJson(transcriptFromSimpleMessages([{ role: "assistant", content: "from chat b" }])));
      });
      await waitFor(() => expect(screen.getByText("from chat b")).toBeInTheDocument());
      expect(screen.queryByText("from chat a")).not.toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading conversation" })).not.toBeInTheDocument();
      expect(screen.getByTestId("thread-header")).toBe(header);
      expect(screen.getByTestId("thread-composer-motion")).toBe(composer);
      await resetThreadSubtest();
    }

    for (const systemOnly of [false, true]) {
      let resolveHistory!: (response: Response) => void;
      vi.mocked(fetch).mockImplementation((input) => String(input).includes("/webui-thread")
        ? new Promise<Response>((resolve) => { resolveHistory = resolve; })
        : Promise.resolve(new Response(null, { status: 404 })));
      render(wrap(makeClient(), <ThreadShell session={session("empty-topic")} title="Empty topic" onToggleSidebar={() => {}} />));
      expect(screen.getByRole("status", { name: "Loading conversation" })).toHaveAttribute("aria-busy", "true");
      await act(async () => {
        resolveHistory(httpJson(transcriptFromSimpleMessages(systemOnly
          ? [{ role: "assistant", content: "Model selected", turnId: "webui-system:model-preset" }]
          : [])));
      });
      await waitFor(() => expect(screen.getByTestId("thread-welcome-layout")).toHaveAttribute("data-layout", "hero"));
      expect(screen.queryByRole("status", { name: "Loading conversation" })).not.toBeInTheDocument();
      expect(within(screen.getByTestId("thread-empty-region")).getByRole("heading", { level: 1, name: "Empty topic" })).toHaveClass("sr-only");
      expect(screen.getByRole("textbox", { name: "Message input" })).toBeEnabled();
      await resetThreadSubtest();
    }

    const cachedClient = makeClient();
    cachedClient.threadCache.set("websocket:cached-topic", transcriptFromSimpleMessages([
      { role: "assistant", content: "Cached answer" },
    ]));
    vi.mocked(fetch).mockImplementation((input) => String(input).includes("/webui-thread")
      ? new Promise<Response>(() => {})
      : Promise.resolve(new Response(null, { status: 404 })));
    render(wrap(cachedClient, <ThreadShell session={session("cached-topic")} title="Cached topic" onToggleSidebar={() => {}} />));
    expect(await screen.findByText("Cached answer")).toBeVisible();
    expect(screen.queryByRole("status", { name: "Loading conversation" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message input" })).toBeEnabled();
  });

  it("keeps thread layout with an actionable retry toast on cold-start history load failure", async () => {
    const client = makeClient();
    let historyCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Acold-fail-chat/webui-thread")) {
        historyCalls += 1;
        if (historyCalls === 1) return new Response("Server unavailable", { status: 500 });
        return httpJson(transcriptFromSimpleMessages([
          { role: "user", content: "Restored question" },
          { role: "assistant", content: "Restored answer" },
        ]));
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(client, <ThreadShell session={session("cold-fail-chat")} title="Cold fail chat" onToggleSidebar={() => {}} />));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load conversation history");
    expect(screen.getByTestId("thread-composer-motion").closest("[data-layout]")).toHaveAttribute("data-layout", "thread");
    expect(screen.queryByTestId("thread-welcome-layout")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Restored answer")).toBeInTheDocument();
    expect(historyCalls).toBe(2);
    expect(screen.queryByText("Could not load conversation history")).not.toBeInTheDocument();
  });

  it("mounts heroBelowComposer only on blank hero and transitions cleanly on first submit", async () => {
    const client = makeClient();
    const scope = { project_path: "/srv/hero-overview", access_mode: "restricted" as const };
    const onCreateChat = vi.fn().mockImplementation(async (_scope, _msg, _preset, onAssigned?: (chatId: string) => void) => {
      onAssigned?.("chat-overview");
      return "chat-overview";
    });
    const { rerender } = render(wrap(client, (
      <ThreadShell
        session={null}
        title="nanobot"
        hideHeader
        onToggleSidebar={() => {}}
        onCreateChat={onCreateChat}
        workspaceScope={scope}
        workspaceDefaultScope={scope}
        heroBelowComposer={<div data-testid="embedded-overview-slot">Embedded overview</div>}
      />
    )));

    const slot = screen.getByTestId("thread-hero-below-composer");
    expect(slot).toContainElement(screen.getByTestId("embedded-overview-slot"));
    expect(screen.getByTestId("thread-welcome-layout")).toHaveAttribute("data-layout", "hero");

    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "Launch from overview" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(onCreateChat).toHaveBeenCalledWith(scope, "Launch from overview", null, expect.any(Function)));
    await waitFor(() => expect(screen.queryByTestId("embedded-overview-slot")).not.toBeInTheDocument());

    await act(async () => {
      rerender(wrap(client, (
        <ThreadShell
          session={session("chat-overview")}
          title="Existing chat"
          onToggleSidebar={() => {}}
          heroBelowComposer={<div data-testid="embedded-overview-slot">Embedded overview</div>}
        />
      )));
    });
    await waitFor(() => expect(client.sendMessage).toHaveBeenCalledWith(
      "chat-overview",
      "Launch from overview",
      undefined,
      expect.objectContaining({ workspaceScope: scope }),
    ));
    expect(screen.queryByTestId("embedded-overview-slot")).not.toBeInTheDocument();

    await resetThreadSubtest();
    const focusedClient = makeClient();
    const onCreateFocused = vi.fn().mockImplementation(async (_scope, _msg, _preset, onAssigned?: (chatId: string) => void) => {
      onAssigned?.("chat-focused");
      return "chat-focused";
    });
    render(wrap(focusedClient, (
      <ThreadShell
        session={null}
        title="nanobot"
        hideHeader
        onToggleSidebar={() => {}}
        onCreateChat={onCreateFocused}
        workspaceScope={scope}
        workspaceDefaultScope={scope}
        heroHeader={<div data-testid="focused-hero-header"><h1>New topic</h1></div>}
        heroFooter={<button type="button" data-testid="focused-hero-footer">View all topics</button>}
      />
    )));
    expect(screen.getByTestId("focused-hero-header")).toBeVisible();
    expect(screen.getByTestId("thread-new-chat-footer")).toContainElement(screen.getByTestId("focused-hero-footer"));
    expect(screen.queryByTestId("thread-hero-below-composer")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "Launch from focused new chat" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(onCreateFocused).toHaveBeenCalledWith(scope, "Launch from focused new chat", null, expect.any(Function)));
    await waitFor(() => expect(screen.queryByTestId("focused-hero-footer")).not.toBeInTheDocument());
  });
});

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("restores in-memory regular and temporary messages across navigation, highlights skill refs, and clears removed sessions", async () => {
    {
      const client = makeClient();
      const { rerender } = render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "persist me across tabs" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expectSendMessageWithTurn(client, "chat-a", "persist me across tabs"));
      expect(screen.getByText("persist me across tabs")).toBeInTheDocument();
      await act(async () => { rerender(wrap(client, <ThreadShell session={session("chat-b")} title="Chat chat-b" onToggleSidebar={() => {}} />)); });
      await act(async () => { rerender(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />)); });
      expect(screen.getByText("persist me across tabs")).toBeInTheDocument();
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      const view = (chatId: string, temporary: boolean, temporaryChatIds: readonly string[]) => wrap(client, (
        <ThreadShell session={session(chatId)} title={temporary ? "Temporary chat" : "Regular chat"}
          temporary={temporary} temporaryChatIds={temporaryChatIds} onToggleSidebar={() => {}} />
      ));
      const retainedTemporaryChats = ["temporary-live"];
      const { rerender } = render(view("temporary-live", true, retainedTemporaryChats));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "keep this only in memory" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expectSendMessageWithTurn(client, "temporary-live", "keep this only in memory"));
      rerender(view("regular", false, retainedTemporaryChats));
      await waitFor(() => { expect(screen.queryByText("keep this only in memory")).not.toBeInTheDocument(); });
      rerender(view("temporary-live", true, retainedTemporaryChats));
      expect(screen.getByText("keep this only in memory")).toBeInTheDocument();
      rerender(view("temporary-cleared", true, ["temporary-cleared"]));
      await waitFor(() => { expect(screen.queryByText("keep this only in memory")).not.toBeInTheDocument(); });
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("skill-reference")} title="Skill reference" onToggleSidebar={() => {}} />));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "Use $github for this" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expectSendMessageWithTurn(client, "skill-reference", "Use $github for this"));
      expect(screen.getByTestId("message-skill-reference-github")).toHaveTextContent(/^\$github$/);
      await resetThreadSubtest();
    }

    const client = makeClient();
    const { rerender } = render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "delete me cleanly" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expectSendMessageWithTurn(client, "chat-a", "delete me cleanly"));
    expect(screen.getByText("delete me cleanly")).toBeInTheDocument();
    await act(async () => {
      rerender(wrap(client, <ThreadShell session={null} title="nanobot" onToggleSidebar={() => {}} />));
    });
    await waitFor(() => { expect(screen.queryByText("delete me cleanly")).not.toBeInTheDocument(); });
    expect(screen.getByRole("textbox")).toBeInTheDocument();
  });

  it("forks using global user index, prevents cross-chat optimistic caching, and preserves live replies/stop controls across navigation", async () => {
    {
      const client = makeClient();
      const onForkChat = vi.fn().mockResolvedValue("chat-fork");
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Along-chat/webui-thread")) {
          return httpJson({
            ...transcriptFromSimpleMessages([
              { role: "user", content: "question 100" },
              { role: "assistant", content: "answer 100" },
            ]),
            page: { before_cursor: "before-question-100", has_more_before: true, loaded_message_count: 2, user_message_offset: 100 },
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("long-chat")} title="Long chat" onToggleSidebar={() => {}} onForkChat={onForkChat} />));
      const actions = await findSideActions("answer 100");
      fireEvent.click(within(actions).getByRole("button", { name: "New chat from here" }));
      await waitFor(() => expect(onForkChat).toHaveBeenCalledWith("long-chat", 101));
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      const { rerender } = render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "only in chat a" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expectSendMessageWithTurn(client, "chat-a", "only in chat a"));
      expect(screen.getByText("only in chat a")).toBeInTheDocument();
      await act(async () => { rerender(wrap(client, <ThreadShell session={session("chat-b")} title="Chat chat-b" onToggleSidebar={() => {}} />)); });
      await waitFor(() => { expect(screen.queryByText("only in chat a")).not.toBeInTheDocument(); });
      await act(async () => { rerender(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />)); });
      expect(screen.getByText("only in chat a")).toBeInTheDocument();
      await act(async () => { rerender(wrap(client, <ThreadShell session={session("chat-b")} title="Chat chat-b" onToggleSidebar={() => {}} />)); });
      await waitFor(() => { expect(screen.queryByText("only in chat a")).not.toBeInTheDocument(); });
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Achat-a/webui-thread")) {
          return httpJson(transcriptFromSimpleMessages([{ role: "user", content: "hello" }]));
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      const { rerender } = render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
      await act(async () => {
        client._emitChat("chat-a", { event: "message", chat_id: "chat-a", text: "live assistant reply" });
      });
      expect(screen.getByText("live assistant reply")).toBeInTheDocument();
      await act(async () => { rerender(wrap(client, <ThreadShell session={null} title="nanobot" onToggleSidebar={() => {}} />)); });
      expect(screen.queryByText("live assistant reply")).not.toBeInTheDocument();
      expect(screen.getByTestId("thread-welcome-layout")).toHaveAttribute("data-layout", "hero");
      await act(async () => { rerender(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />)); });
      await waitFor(() => expect(screen.getByText("live assistant reply")).toBeInTheDocument());
      await resetThreadSubtest();
    }

    const client = makeClient();
    const view = (chatId: string) => wrap(client, <ThreadShell session={session(chatId)} title={`Chat ${chatId}`} onToggleSidebar={() => {}} />);
    const { rerender } = render(view("chat-a"));
    await act(async () => {
      client._emitChat("chat-a", {
        event: "goal_status", chat_id: "chat-a", turn_id: "running-chat-a-turn", status: "running", started_at: Date.now() / 1000,
      });
    });
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    await act(async () => { rerender(view("chat-b")); });
    expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
    await act(async () => { rerender(view("chat-a")); });
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
  });

  it("keeps live fork replies when canonical refresh omits an earlier answer and recovers truncated streams on reconnect", async () => {
    {
      const client = makeClient();
      let historyCalls = 0;
      let secondTurnId = "";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Achat-fork/webui-thread")) {
          historyCalls += 1;
          return httpJson(streamedThreadPayload("chat-fork", historyCalls === 1
            ? [{ role: "user", content: "first fork question", turnId: "first-fork-turn" }]
            : [
                { role: "user", content: "first fork question", turnId: "first-fork-turn" },
                { role: "user", content: "second fork question", turnId: secondTurnId },
              ]));
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("chat-fork")} title="Chat chat-fork" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("first fork question")).toBeInTheDocument());
      await act(async () => {
        client._emitChat("chat-fork", {
          event: "message", chat_id: "chat-fork", text: "first fork answer", turn_id: "first-fork-turn", turn_seq: 2,
        });
      });
      expect(screen.getByText("first fork answer")).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "second fork question" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expectSendMessageWithTurn(client, "chat-fork", "second fork question"));
      secondTurnId = client.sendMessage.mock.calls[0]?.[3]?.turnId ?? "";
      expect(secondTurnId).not.toBe("");
      expect(screen.getByText("second fork question")).toBeInTheDocument();
      await act(async () => { client._emitSessionUpdate("chat-fork"); });
      await waitFor(() => expect(historyCalls).toBe(2));
      const firstQuestion = screen.getByText("first fork question");
      const firstAnswer = screen.getByText("first fork answer");
      const secondQuestion = screen.getByText("second fork question");
      expect(firstQuestion.compareDocumentPosition(firstAnswer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(firstAnswer.compareDocumentPosition(secondQuestion) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await resetThreadSubtest();
    }

    const client = makeClient();
    const turnId = "resume-turn";
    const streamId = "resume-answer";
    let historyCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Aresume-chat/webui-thread")) {
        historyCalls += 1;
        return httpJson({
          ...streamedThreadPayload("resume-chat",
            historyCalls === 1
              ? [{ role: "user", content: "question", turnId }]
              : [
                  { role: "user", content: "question", turnId },
                  { role: "assistant", content: "partial answer completed while away", turnId, streamId },
                ],
            historyCalls === 1 ? [] : [turnId],
          ),
          has_pending_tool_calls: historyCalls === 1,
        });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(client, <ThreadShell session={session("resume-chat")} title="Resume chat" onToggleSidebar={() => {}} />));
    await waitFor(() => expect(screen.getByText("question")).toBeInTheDocument());
    act(() => {
      client._emitChat("resume-chat", { event: "goal_status", chat_id: "resume-chat", turn_id: turnId, status: "running", started_at: 1_700 });
      client._emitChat("resume-chat", { event: "delta", chat_id: "resume-chat", turn_id: turnId, turn_seq: 2, stream_id: streamId, text: "partial answer" });
    });
    await waitFor(() => expect(screen.getByText("partial answer")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    expect(historyCalls).toBe(1);
    act(() => client._emitStatus("reconnecting"));
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
    act(() => client._emitStatus("open"));
    await waitFor(() => expect(historyCalls).toBe(2));
    await waitFor(() => expect(screen.getByText("partial answer completed while away")).toBeInTheDocument());
    expect(screen.queryByText("partial answer")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
  });

  it("adopts disjoint latest-window resets on update and on cached session return", async () => {
    {
      const client = makeClient();
      let historyCalls = 0;
      const canonicalTurnId = "turn-new-window";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Awindow-reset-chat/webui-thread")) {
          historyCalls += 1;
          return httpJson({
            ...transcriptFromSimpleMessages(historyCalls === 1
              ? [{ id: "expired-window-replay", role: "assistant", content: "row from the expired latest window", turnId: "turn-old-window" }]
              : [
                  { role: "user", content: "question in the new latest window", turnId: canonicalTurnId },
                  { id: "new-window-replay", role: "assistant", content: "answer in the new latest window", turnId: canonicalTurnId },
                ]),
            has_pending_tool_calls: false,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("window-reset-chat")} title="Window reset" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("row from the expired latest window")).toBeInTheDocument());
      act(() => client._emitSessionUpdate("window-reset-chat", "thread"));
      await waitFor(() => expect(screen.getByText("answer in the new latest window")).toBeInTheDocument());
      expect(screen.queryByText("row from the expired latest window")).not.toBeInTheDocument();
      expect(client.reconcileCanonicalCompletion).toHaveBeenCalledWith(
        "window-reset-chat", expect.any(Number), expect.arrayContaining([canonicalTurnId]),
        { observedTurnIds: [canonicalTurnId], hasPendingToolCalls: false, activeTurnId: null },
      );
      await resetThreadSubtest();
    }

    const client = makeClient();
    let chatACalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("websocket%3Alineage-chat-a/webui-thread")) {
        chatACalls += 1;
        return httpJson({
          ...transcriptFromSimpleMessages(chatACalls === 1
            ? [{ id: "old-lineage-replay", role: "assistant", content: "committed old lineage" }]
            : [{ id: "new-lineage-replay", role: "assistant", content: "disjoint new lineage" }]),
          has_pending_tool_calls: false,
        });
      }
      if (url.includes("websocket%3Alineage-chat-b/webui-thread")) {
        return httpJson(transcriptFromSimpleMessages([{ role: "assistant", content: "other lineage chat" }]));
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    const view = (chatId: string) => wrap(client, <ThreadShell session={session(chatId)} title={`Chat ${chatId}`} onToggleSidebar={() => {}} />);
    const { rerender } = render(view("lineage-chat-a"));
    await waitFor(() => expect(screen.getByText("committed old lineage")).toBeInTheDocument());
    rerender(view("lineage-chat-b"));
    await waitFor(() => expect(screen.getByText("other lineage chat")).toBeInTheDocument());
    rerender(view("lineage-chat-a"));
    await waitFor(() => expect(chatACalls).toBe(2));
    expect(await screen.findByText("disjoint new lineage")).toBeInTheDocument();
    expect(screen.queryByText("committed old lineage")).not.toBeInTheDocument();
    act(() => client._emitSessionUpdate("lineage-chat-a", "thread"));
    await waitFor(() => expect(chatACalls).toBe(3));
    await waitFor(() => expect(screen.getByText("disjoint new lineage")).toBeInTheDocument());
    expect(screen.queryByText("committed old lineage")).not.toBeInTheDocument();
  });

  it("protects durable post-request tails, commits empty resets for rejected turns, and reconciles once in StrictMode", async () => {
    {
      const client = makeClient();
      let historyCalls = 0;
      let resolveRefresh: ((value: ReturnType<typeof httpJson>) => void) | null = null;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (!String(input).includes("websocket%3Areset-tail-race/webui-thread")) {
          return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
        }
        historyCalls += 1;
        if (historyCalls === 1) {
          return Promise.resolve(httpJson(transcriptFromSimpleMessages([
            { id: "old-canonical-replay", role: "assistant", content: "old canonical row" },
          ])));
        }
        return new Promise((resolve) => { resolveRefresh = resolve; });
      }));
      render(wrap(client, <ThreadShell session={session("reset-tail-race")} title="Reset tail race" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(screen.getByText("old canonical row")).toBeInTheDocument());
      act(() => client._emitSessionUpdate("reset-tail-race", "thread"));
      await waitFor(() => expect(historyCalls).toBe(2));
      act(() => {
        client._emitChat("reset-tail-race", {
          event: "message", chat_id: "reset-tail-race",
          text: "local durable row after request", turn_id: "durable-post-request-turn", turn_seq: 2,
        });
      });
      await waitFor(() => expect(screen.getByText("local durable row after request")).toBeInTheDocument());
      await act(async () => {
        resolveRefresh?.(httpJson({
          ...transcriptFromSimpleMessages([
            { id: "disjoint-canonical-replay", role: "assistant", content: "disjoint canonical reset row" },
          ]),
          has_pending_tool_calls: false,
        }));
        await Promise.resolve();
      });
      expect(screen.getByText("old canonical row")).toBeInTheDocument();
      expect(screen.getByText("local durable row after request")).toBeInTheDocument();
      expect(screen.queryByText("disjoint canonical reset row")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      let historyCalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Aempty-reset-chat/webui-thread")) {
          historyCalls += 1;
          if (historyCalls > 1) return httpJson({
            schemaVersion: 3, projection: "events", events: [], completed_turn_ids: [], has_pending_tool_calls: false,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }));
      render(wrap(client, <ThreadShell session={session("empty-reset-chat")} title="Empty reset" onToggleSidebar={() => {}} />));
      await waitFor(() => expect(historyCalls).toBe(1));
      const input = screen.getByRole("textbox", { name: "Message input" });
      fireEvent.change(input, { target: { value: "rejected local turn" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(screen.getByText("rejected local turn")).toBeInTheDocument());
      const rejectedTurnId = client.sendMessage.mock.calls[0]?.[3]?.turnId;
      expect(rejectedTurnId).toBeTruthy();
      act(() => client._emitError({
        kind: "turn_rejected", chatId: "empty-reset-chat", turnId: rejectedTurnId!, detail: "message_rejected",
      }));
      act(() => {
        client._emitError({
          kind: "turn_rejected", chatId: "empty-reset-chat",
          turnId: client.sendMessage.mock.calls[0][3]!.turnId!,
        });
        client._emitSessionUpdate("empty-reset-chat", "thread");
      });
      await waitFor(() => expect(historyCalls).toBe(2));
      await waitFor(() => expect(screen.queryByText("rejected local turn")).not.toBeInTheDocument());
      expect(client.reconcileCanonicalCompletion).toHaveBeenCalledWith(
        "empty-reset-chat", expect.any(Number), [],
        { observedTurnIds: [], hasPendingToolCalls: false, activeTurnId: null },
      );
      await resetThreadSubtest();
    }

    const client = makeClient();
    const turnId = "turn-strict-canonical";
    let canonicalComplete = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("websocket%3Astrict-canonical/webui-thread")) {
        return httpJson({
          ...streamedThreadPayload("strict-canonical",
            canonicalComplete
              ? [
                  { role: "user", content: "strict question", turnId },
                  { role: "assistant", content: "strict canonical answer", turnId, streamId: "strict-answer" },
                ]
              : [{ role: "user", content: "strict question", turnId }],
            canonicalComplete ? [turnId] : [],
          ),
          has_pending_tool_calls: !canonicalComplete,
        });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(client, <StrictMode><ThreadShell session={session("strict-canonical")} title="Strict canonical" onToggleSidebar={() => {}} /></StrictMode>));
    await waitFor(() => expect(screen.getByText("strict question")).toBeInTheDocument());
    act(() => {
      client._emitChat("strict-canonical", {
        event: "goal_status", chat_id: "strict-canonical", status: "running", started_at: 2_100, turn_id: turnId,
      });
      client._emitChat("strict-canonical", {
        event: "delta", chat_id: "strict-canonical", text: "strict partial",
        turn_id: turnId, turn_seq: 2, stream_id: "strict-answer",
      });
    });
    await waitFor(() => expect(screen.getByText("strict partial")).toBeInTheDocument());
    client.reconcileCanonicalCompletion.mockClear();
    canonicalComplete = true;
    act(() => client._emitSessionUpdate("strict-canonical", "thread"));
    await waitFor(() => expect(screen.getByText("strict canonical answer")).toBeInTheDocument());
    expect(client.reconcileCanonicalCompletion).toHaveBeenCalledTimes(1);
    expect(client.canReconcileCanonicalCompletion).toHaveBeenCalled();
  });
});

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

  it("finds the live tail before and during an open conversation search", async () => {
    const client = makeClient();
    const chatId = "live-search";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/session-search")) return httpJson({ matches: [] });
      if (String(input).includes("/webui-thread")) return httpJson(transcriptFromSimpleMessages([{ role: "user", content: "Earlier question" }]));
      return new Response("{}", { status: 404 });
    }));
    render(wrap(client, <ThreadShell session={session(chatId)} title="Search" onToggleSidebar={() => {}} />));
    await screen.findByText("Earlier question");
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "Next question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const delta = (turn_seq: number, text: string) => act(() => client._emitChat(chatId, {
      event: "delta", chat_id: chatId, turn_id: client.getRunTurnId(chatId)!, stream_id: "answer", turn_seq, text,
    }));
    delta(2, "First");
    await screen.findByText("First");
    delta(3, " second");
    await screen.findByText("First second");
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const search = await screen.findByRole("combobox", { name: "Search messages" });
    fireEvent.change(search, { target: { value: "second" } });
    await screen.findByRole("option", { name: /second/ });
    delta(4, " third");
    expect(await screen.findByRole("option", { name: /third/ })).toBeVisible();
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
      const projection = vi.spyOn(display, "projectWebuiThreadMessages");
      const windowProjection = vi.spyOn(windows, "projectHistory");
      const messageCache = new ThreadMessageCache(() => false);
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
              messageCache={messageCache}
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
        projection.mockClear();
        windowProjection.mockClear();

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
        expect(projection).not.toHaveBeenCalled();
        expect(windowProjection).not.toHaveBeenCalled();
        expect(composerSpy).toHaveBeenCalledTimes(0);
        expect(railSpy).toHaveBeenCalledTimes(0);
        expect(screen.getByText(/chunk-0 chunk-1 .* chunk-40/)).toBeInTheDocument();

        const fullText = Array.from({ length: 41 }, (_, idx) => `chunk-${idx}`).join(" ");
        expect(messageCache.readLoadedMessages(`websocket:${chatId}`)[0].at(-1)?.content).toBe(fullText);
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
        projection.mockRestore();
        windowProjection.mockRestore();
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

function traceDetailThread(
  deferred: boolean,
  answer: string,
  revision?: string,
): WebuiThreadPersistedPayload {
  return canonicalThreadPayload({
    schemaVersion: 3,
    ...(revision ? { revision } : {}),
    messages: [
      {
        id: "trace-shared",
        role: "tool",
        kind: "trace",
        content: deferred ? "exec(…)" : 'exec({"command":"echo full"})',
        traces: [deferred ? "exec(…)" : 'exec({"command":"echo full"})'],
        ...(deferred
          ? {
              traceDetail: {
                ref: "1.history-aaaaaaaaaaaaaaaaaaaa",
                bytes: 40_000,
                traceCount: 1,
              },
            }
          : {}),
        createdAt: 1_000,
      },
      {
        id: "answer-shared",
        role: "assistant",
        content: answer,
        createdAt: 2_000,
      },
    ],
  })!;
}

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("resolves out-of-window exec sessions and surfaces/retries deferred trace-detail request failures", async () => {
    {
      const client = makeClient();
      const id = "012345abcdef";
      const command = { cmd: "bun run test --token secret-value" };
      const sessionArgs = { session_id: id, until_exit: true };
      const events = [
        { event: "message", chat_id: "command-history", projection_id: "initial-exec", kind: "progress",
          text: `exec(${JSON.stringify(command)})`, tool_events: [{ name: "exec", phase: "end", call_id: "exec-1", arguments: command,
            result: `Process running. session_id: ${id}\nRuntime remaining: 100.0s\nElapsed: 1.0s\nInitial wait ended; session remains active.` }] },
        ...Array.from({ length: 150 }, (_, index) => ({ event: "user_message", chat_id: "command-history",
          projection_id: `old-${index}`, text: `older question ${index}`, starts_turn: true })),
        { event: "message", chat_id: "command-history", projection_id: "session-call", kind: "progress",
          text: `exec_session(${JSON.stringify(sessionArgs)})`, tool_events: [{ name: "exec_session", phase: "end",
            call_id: "poll-1", arguments: sessionArgs, result: "Exit code: 0\nElapsed: 2.0s" }] },
        { event: "message", chat_id: "command-history", projection_id: "final-answer", text: "Command answer" },
      ];
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => String(input).includes("/webui-thread")
        ? Promise.resolve(httpJson({ schemaVersion: 3, projection: "events", events }))
        : Promise.resolve({ ok: false, status: 404, json: async () => ({}) })));
      render(wrap(client, <ThreadShell session={session("command-history")} title="Command history" onToggleSidebar={() => {}} />));
      await screen.findByText("Command answer");
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      await waitFor(() => {
        const cmd = screen.getByText("bun run test --token ••••");
        expect(cmd.closest("[data-trajectory-command]")).toHaveTextContent(/^\$\s*bun run test --token ••••/);
      });
      expect(document.body).not.toHaveTextContent(id);
      expect(document.body).not.toHaveTextContent("secret-value");
      expect(screen.queryByText("older question 0")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    const client = makeClient();
    let detailCalls = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/webui-thread/trace-detail?")) {
        detailCalls += 1;
        if (detailCalls === 1) {
          return Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
        }
        return Promise.resolve(httpJson({
          message_id: "history-aaaaaaaaaaaaaaaaaaaa",
          events: [{
            event: "message",
            chat_id: "trace-detail-retry",
            projection_id: "trace-deferred",
            kind: "progress",
            text: 'exec({"command":"echo full"})',
          }],
        }));
      }
      if (url.includes("websocket%3Atrace-detail-retry/webui-thread")) {
        return Promise.resolve(httpJson({
          schemaVersion: 3,
          messages: [
            {
              id: "trace-deferred",
              role: "tool",
              kind: "trace",
              content: "exec(…)",
              traces: ["exec(…)"],
              traceDetail: {
                ref: "1.history-aaaaaaaaaaaaaaaaaaaa",
                bytes: 40_000,
                traceCount: 1,
              },
              createdAt: 1_000,
            },
            { id: "answer", role: "assistant", content: "done", createdAt: 2_000 },
          ],
        }));
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(wrap(
      client,
      <ThreadShell
        session={session("trace-detail-retry")}
        title="Trace detail retry"
        onToggleSidebar={() => {}}
      />,
    ));

    await screen.findByText("done");
    const activity = screen.getByRole("button", { name: /^Worked/ });
    fireEvent.click(activity);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load details",
    );
    expect(detailCalls).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(detailCalls).toBe(2));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    await waitFor(() => expect(document.body).toHaveTextContent("echo full"));

    fireEvent.click(screen.getByRole("button", { name: /Collapse activity/ }));
    fireEvent.click(activity);
    await act(async () => Promise.resolve());
    expect(detailCalls).toBe(2);
  });

  it("hydrates deferred activity in independently paged navigation windows for normal and fragment pages", async () => {
    for (const fragment of [false, true]) {
      const client = makeClient();
      const id = "012345abcdef";
      let detailCalls = 0;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/prompts")) return Promise.resolve(httpJson({ prompts: [{
          id: "old-user", preview: "Old question", answerPreview: "old answer", createdAt: 1,
          cursor: "0", turnId: "old-turn",
        }] }));
        if (url.includes("/trace-detail?")) {
          detailCalls += 1;
          return Promise.resolve(httpJson({
            message_id: "history-aaaaaaaaaaaaaaaaaaaa", events: [{
              event: "message", chat_id: "trace-navigation", projection_id: "old-trace", kind: "progress",
              text: 'exec({"command":"echo historical"})',
              tool_events: [{ name: "exec", phase: "end", call_id: "navigation-exec",
                arguments: { command: "echo historical" },
                result: `Process running. session_id: ${id}\nRuntime remaining: 100.0s\nElapsed: 1.0s\nInitial wait ended; session remains active.` }],
            }],
          }));
        }
        if (url.includes("after=0")) return Promise.resolve(httpJson({
          schemaVersion: 3, projection: "events", events: [
            { event: "user_message", chat_id: "trace-navigation", projection_id: "old-user", text: "Old question", starts_turn: true },
            { event: "message", chat_id: "trace-navigation", projection_id: "old-trace", kind: "progress", text: "exec(…)",
              trace_detail: { ref: "1.history-aaaaaaaaaaaaaaaaaaaa", bytes: 40_000, traceCount: 1 } },
            { event: "message", chat_id: "trace-navigation", projection_id: "old-check", kind: "progress",
              text: `exec_session({"session_id":"${id}"})`,
              tool_events: [{ name: "exec_session", phase: "end", call_id: "navigation-check",
                arguments: { session_id: id }, result: "Exit code: 0\nElapsed: 2.0s" }] },
            { event: "message", chat_id: "trace-navigation", projection_id: "old-answer", text: "old answer" },
          ], page: { user_message_offset: 0, has_more_before: false, has_more_after: true, after_cursor: "1",
            ...(fragment ? { history_generation: "generation-a", record_range: { turn: 0, start: 0, end: 4 } } : {}) },
        }));
        if (url.includes("/webui-thread")) return Promise.resolve(httpJson({
          schemaVersion: 3, messages: [{ id: "latest-answer", role: "assistant", content: "latest answer", createdAt: 100 }],
        }));
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      render(wrap(client, <ThreadShell session={session("trace-navigation")} title="Trace navigation" onToggleSidebar={() => {}} />,
        null, "tok", ["webui.prompt-navigation.v1"]));
      await screen.findByText("latest answer");
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
      const navDialog = await screen.findByRole("dialog");
      fireEvent.click(within(navDialog).getByRole("option", { name: "Jump to message: Old question" }));
      await screen.findByText("old answer");
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      await waitFor(() => {
        const cmd = screen.getByText("echo historical");
        expect(cmd.closest("[data-trajectory-command]"), String(fragment)).toHaveTextContent(/^\$\s*echo historical/);
      });
      expect(detailCalls, String(fragment)).toBe(1);
      expect(document.body, String(fragment)).not.toHaveTextContent(id);
      fireEvent.click(screen.getByRole("button", { name: "Scroll to bottom" }));
      await screen.findByText("latest answer");
      expect(screen.queryByText("old answer"), String(fragment)).not.toBeInTheDocument();
      await resetThreadSubtest();
    }
  });

  it("isolates deferred trace-detail reads and failures across history invalidations, returns, and session switches", async () => {
    {
      const { client, receive } = createStreamClient();
      let resolveOld!: (value: Response) => void;
      const oldDetail = new Promise<Response>((resolve) => { resolveOld = resolve; });
      const detail = (text: string) => httpJson({ message_id: "history-aaaaaaaaaaaaaaaaaaaa", events: [
        { event: "message", chat_id: "trace-replaced", projection_id: "trace-shared", kind: "progress", text: `exec({"command":"echo ${text}"})` },
      ] }) as Response;
      const readDetail = vi.fn().mockReturnValueOnce(oldDetail).mockResolvedValue(detail("current details"));
      const oldThread = traceDetailThread(true, "old answer");
      const newThread = traceDetailThread(true, "replacement answer");
      let thread = oldThread;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (String(input).includes("/trace-detail?")) return readDetail();
        if (String(input).includes("/webui-thread")) return Promise.resolve(httpJson(thread));
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      render(<ClientProvider client={client} token="tok">
        <ThreadShell session={session("trace-replaced")} title="Trace replacement" onToggleSidebar={() => {}} />
      </ClientProvider>);
      await screen.findByText("old answer");
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      await waitFor(() => expect(readDetail).toHaveBeenCalled());
      thread = newThread;
      act(() => receive({ event: "history_invalidated", chat_id: "trace-replaced" }));
      await screen.findByText("replacement answer");
      await act(async () => resolveOld(detail("obsolete suffix")));
      expect(screen.getByText("replacement answer")).toBeVisible();
      expect(document.body).not.toHaveTextContent("obsolete suffix");
      if (!screen.queryByRole("button", { name: /Collapse activity/ })) {
        fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      }
      await waitFor(() => expect(document.body).toHaveTextContent("current details"));
      expect(document.body).not.toHaveTextContent("obsolete suffix");
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      let resolveOld!: (response: Response) => void;
      const oldRequest = new Promise<Response>((resolve) => { resolveOld = resolve; });
      let detailCalls = 0;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/webui-thread/trace-detail?")) {
          detailCalls += 1;
          if (detailCalls === 1) return oldRequest;
          return Promise.resolve(httpJson({ message_id: "history-aaaaaaaaaaaaaaaaaaaa", events: [{
            event: "message", chat_id: "detail-return-a", projection_id: "trace-shared", kind: "progress",
            text: 'exec({"command":"echo fresh"})',
          }] }));
        }
        if (url.includes("websocket%3Adetail-return-a/webui-thread")) return Promise.resolve(httpJson(traceDetailThread(true, "answer-a")));
        if (url.includes("websocket%3Adetail-return-b/webui-thread")) return Promise.resolve(httpJson(traceDetailThread(false, "answer-b")));
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      const view = (chatId: string) => wrap(client,
        <ThreadShell session={session(chatId)} title="Detail return" onToggleSidebar={() => {}} />);
      const { rerender } = render(view("detail-return-a"));
      await screen.findByText("answer-a");
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      await waitFor(() => expect(detailCalls).toBe(1));
      rerender(view("detail-return-b"));
      await screen.findByText("answer-b");
      rerender(view("detail-return-a"));
      await screen.findByText("answer-a");
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      await waitFor(() => expect(detailCalls).toBe(2));
      await waitFor(() => expect(document.body).toHaveTextContent("echo fresh"));
      await act(async () => resolveOld(httpJson({ message_id: "history-aaaaaaaaaaaaaaaaaaaa", events: [{
        event: "message", chat_id: "detail-return-a", projection_id: "trace-shared", kind: "progress",
        text: 'exec({"command":"echo stale"})',
      }] })));
      expect(document.body).not.toHaveTextContent("echo stale");
      await resetThreadSubtest();
    }

    {
      const client = makeClient();
      const detailUrls: string[] = [];
      let rejectDetail!: (reason: Error) => void;
      const pendingDetail = new Promise<Response>((_resolve, reject) => { rejectDetail = reject; });
      const cachedB = traceDetailThread(false, "done-b", "rev-b");
      client.threadCache.set("websocket:trace-failure-b", cachedB);
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/webui-thread/trace-detail?")) {
          detailUrls.push(url);
          return pendingDetail;
        }
        if (url.includes("websocket%3Atrace-failure-a/webui-thread")) {
          return Promise.resolve(httpJson(traceDetailThread(true, "done-a")));
        }
        if (url.includes("websocket%3Atrace-failure-b/webui-thread")) {
          return Promise.resolve(httpJson(cachedB));
        }
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      const view = (chatId: string) => wrap(client,
        <ThreadShell session={session(chatId)} title={`Trace ${chatId}`} onToggleSidebar={() => {}} />);
      const { rerender } = render(view("trace-failure-a"));
      await screen.findByText("done-a");
      fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
      rerender(view("trace-failure-b"));
      await screen.findByText("done-b");
      await act(async () => rejectDetail(new Error("late failure")));
      expect(detailUrls).toHaveLength(1);
      expect(detailUrls[0]).toContain("websocket%3Atrace-failure-a");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    const client = makeClient();
    const detailUrls: string[] = [];
    const cachedB = traceDetailThread(false, "cached-b", "rev-visible-b");
    client.threadCache.set("websocket:visible-failure-b", cachedB);
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/webui-thread/trace-detail?")) {
        detailUrls.push(url);
        return Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
      }
      if (url.includes("websocket%3Avisible-failure-a/webui-thread")) {
        return Promise.resolve(httpJson(traceDetailThread(true, "failed-a")));
      }
      if (url.includes("websocket%3Avisible-failure-b/webui-thread")) {
        return Promise.resolve(httpJson(cachedB));
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    }));
    const view = (chatId: string) => wrap(client,
      <ThreadShell session={session(chatId)} title={`Trace ${chatId}`} onToggleSidebar={() => {}} />);
    const { rerender } = render(view("visible-failure-a"));
    await screen.findByText("failed-a");
    fireEvent.click(screen.getByRole("button", { name: /^Worked/ }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    rerender(view("visible-failure-b"));
    await screen.findByText("cached-b");
    expect(detailUrls).toHaveLength(1);
    expect(detailUrls[0]).toContain("websocket%3Avisible-failure-a");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
