import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ThreadShell } from "@/components/thread/ThreadShell";
import { ToastProvider } from "@/components/ui/toast";
import { useSessions } from "@/hooks/useSessions";
import {
  makeClient,
  wrap,
  expectSendMessageWithTurn,
  session,
  resetThreadSubtest,
  setupThreadShell,
} from "./thread-shell-fixtures";
import { transcriptFromSimpleMessages, httpJson } from "./thread-shell-payloads";
import { settingsWithFastPreset } from "./thread-shell-settings";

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
      expect(screen.queryByRole("button", { name: "Write code" }), String(temporary)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Make a plan" }), String(temporary)).not.toBeInTheDocument();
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
    // Clears previous thread immediately while next session loads.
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

    // Replaces initial history skeleton with empty composer when empty or system-only.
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

    // Keeps cached messages visible while the first history revalidation is pending.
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
  });
});
