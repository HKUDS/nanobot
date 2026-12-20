import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ThreadShell } from "@/components/thread/ThreadShell";
import { ToastProvider } from "@/components/ui/toast";
import * as clipboard from "@/lib/clipboard";
import { CLI_APPS_CHANGED_EVENT } from "@/lib/cli-app-events";
import type { CliAppsPayload } from "@/lib/types";
import {
  makeClient,
  wrap,
  expectSendMessageWithTurn,
  session,
  resetThreadSubtest,
  setupThreadShell,
} from "./thread-shell-fixtures";
import { httpJson } from "./thread-shell-payloads";

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("cancels active or blocked goals via system command and handles offline and retryable cancellation failures", async () => {
    for (const status of ["active", "blocked"] as const) {
      const client = makeClient();
      const chatId = `cancel-${status}`;
      let complete!: () => void;
      client.sendSystemCommand.mockImplementation(() => new Promise<void>((resolve) => { complete = resolve; }));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Goal" onToggleSidebar={() => {}} />));
      await act(async () => {});
      act(() => {
        client._emitChat(chatId, { event: "goal_state", chat_id: chatId, goal_state: { active: status === "active", status, objective: "Ship the release" } });
        client._emitChat(chatId, { event: "goal_status", chat_id: chatId, turn_id: "running-turn", status: "running", started_at: 100 });
        client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: "running-turn", stream_id: "live", text: "Still responding" });
      });
      await screen.findByText("Still responding");
      expect(screen.getByRole("button", { name: "Stop response" })).toBeVisible();
      const input = screen.getByRole("textbox", { name: "Message input" });
      fireEvent.change(input, { target: { value: "Keep my draft" } });
      fireEvent.click(await screen.findByRole("button", { name: "Show full goal" }));
      const button = screen.getByRole("button", { name: "Cancel goal" });
      fireEvent.click(button);
      expect(button).toBeDisabled();
      fireEvent.click(button);
      expect(client.sendSystemCommand).toHaveBeenCalledTimes(1);
      expect(client.sendSystemCommand).toHaveBeenCalledWith(chatId, "/cancel_goal");
      expect(screen.getByRole("dialog", { name: "Goal" })).toBeVisible();
      expect(input).toHaveValue("Keep my draft");
      expect(client.sendMessage).not.toHaveBeenCalled();
      expect(client.finishRunLocally).not.toHaveBeenCalled();
      expect(client.getRunState(chatId).active).toBe(true);
      act(() => {
        if (status === "active") client._emitChat(chatId, { event: "turn_end", chat_id: chatId, turn_id: "running-turn" });
        client._emitChat(chatId, { event: "goal_state", chat_id: chatId, goal_state: { active: false } });
      });
      await waitFor(() => expect(screen.queryByRole("button", { name: "Show full goal" })).not.toBeInTheDocument());
      await act(async () => complete());
      expect(input).toHaveValue("Keep my draft");
      expect(within(screen.getByTestId("thread-message-region")).queryByText("/cancel_goal")).not.toBeInTheDocument();
      fireEvent.change(input, { target: { value: "" } });
      if (status === "blocked") {
        act(() => client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: "running-turn", stream_id: "live", text: " after goal cancellation" }));
        expect(await screen.findByText("Still responding after goal cancellation")).toBeVisible();
        expect(screen.getByRole("button", { name: "Stop response" })).toBeVisible();
      } else {
        expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      }
      await resetThreadSubtest();
    }

    // Disables offline goal cancellation and treats an unchanged goal after a control reply as a retryable failure.
    const client = makeClient();
    const chatId = "cancel-failure";
    render(<ToastProvider>{wrap(client, <ThreadShell session={session(chatId)} title="Goal" onToggleSidebar={() => {}} />)}</ToastProvider>);
    await act(async () => {});
    act(() => {
      client._emitChat(chatId, { event: "goal_state", chat_id: chatId, goal_state: { active: false, status: "blocked", objective: "Ship the release" } });
      client._emitStatus("closed");
    });
    fireEvent.click(await screen.findByRole("button", { name: "Show full goal" }));
    const button = screen.getByRole("button", { name: "Cancel goal" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(client.sendSystemCommand).not.toHaveBeenCalled();
    act(() => client._emitStatus("open"));
    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not cancel goal. Try again.");
    expect(button).toBeEnabled();
    expect(screen.getByRole("dialog", { name: "Goal" })).toBeVisible();
    client.sendSystemCommand.mockImplementationOnce(async () => {
      client._emitChat(chatId, { event: "goal_state", chat_id: chatId, goal_state: { active: false } });
    });
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Show full goal" })).not.toBeInTheDocument());
    expect(client.sendSystemCommand).toHaveBeenCalledTimes(2);
  });

  it("handles typed /cancel_goal without interrupting streams and opens slash commands on blank welcome", async () => {
    {
      const client = makeClient();
      const chatId = "cancel-slash";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/api/commands")
        ? httpJson({ commands: [{ command: "/cancel_goal", title: "Cancel goal", description: "Cancel the goal", icon: "square", lifecycle: "side_channel", accepts_args: false }] })
        : new Response(null, { status: 404 })));
      render(wrap(client, <ThreadShell session={session(chatId)} title="Goal" onToggleSidebar={() => {}} />), { wrapper: ToastProvider });
      await act(async () => {});
      act(() => {
        client._emitChat(chatId, { event: "goal_status", chat_id: chatId, turn_id: "unrelated", status: "running", started_at: 100 });
        client._emitChat(chatId, { event: "delta", chat_id: chatId, turn_id: "unrelated", stream_id: "live", text: "Unrelated reply" });
        client._emitStatus("closed");
      });
      const input = screen.getByRole("textbox", { name: "Message input" });
      fireEvent.change(input, { target: { value: "/cancel_goal" } });
      expect(await screen.findByRole("option", { name: /Cancel goal/ })).toBeVisible();
      fireEvent.keyDown(input, { key: "Escape" });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(await screen.findByText("Reconnect to cancel the goal.")).toBeVisible();
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      expect(input).toHaveValue("/cancel_goal");
      act(() => client._emitStatus("open"));
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      expect(client.sendMessage).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(input).toHaveValue(""));
      expect(client.sendSystemCommand).not.toHaveBeenCalled();
      expectSendMessageWithTurn(client, chatId, "/cancel_goal");
      const region = within(screen.getByTestId("thread-message-region"));
      expect(region.getByTestId("message-slash-command")).toHaveTextContent("/cancel_goal");
      act(() => client._emitChat(chatId, {
        event: "message", chat_id: chatId, turn_id: client.sendMessage.mock.calls[0][3]?.turnId,
        side_channel: true, text: "No goal to cancel.",
      }));
      expect(await region.findByText("No goal to cancel.")).toBeVisible();
      expect(client.finishRunLocally).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Stop response" })).toBeVisible();
      await resetThreadSubtest();
    }

    const client = makeClient();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/api/commands")) {
        return httpJson({
          commands: [{
            command: "/inspect", title: "Inspect session", description: "Inspect a session.",
            icon: "history", arg_hint: "[n]", lifecycle: "side_channel", accepts_args: true,
          }],
        });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    render(wrap(client, <ThreadShell session={null} title="nanobot" onToggleSidebar={() => {}} />));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      "/api/commands", expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
    ));
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/" } });
    expect(screen.getByRole("listbox", { name: "Slash commands" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/inspect/i })).toBeInTheDocument();
  });

  it("loads mention catalogs on demand, retries failed loads, and offers cross-project sessions in restricted mode", async () => {
    // Loads mention catalogs only on demand and ignores window focus.
    {
      const originalFetch = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation((input, init) => {
        if (String(input).includes("cli-apps")) return Promise.resolve(httpJson({ apps: [], installed_count: 0 }));
        if (String(input).includes("mcp-presets")) return Promise.resolve(httpJson({ presets: [], installed_count: 0 }));
        return originalFetch(input, init);
      });
      render(wrap(makeClient(), <ThreadShell session={session("lazy-mentions")} title="Lazy mentions" onToggleSidebar={() => {}} />));
      const input = await screen.findByLabelText("Message input");
      const catalogCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => /cli-apps|mcp-presets/.test(String(url)));
      fireEvent.change(input, { target: { value: "hello", selectionStart: 5 } });
      fireEvent(window, new Event("focus"));
      expect(catalogCalls()).toHaveLength(0);
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      await waitFor(() => expect(catalogCalls()).toHaveLength(2));
      fireEvent(window, new Event("focus"));
      fireEvent.change(input, { target: { value: "@app", selectionStart: 4 } });
      fireEvent.change(input, { target: { value: "", selectionStart: 0 } });
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      expect(catalogCalls()).toHaveLength(2);
      await resetThreadSubtest();
    }

    // Retries a failed mention catalog when the user opens mentions again.
    {
      vi.mocked(fetch).mockResolvedValue({ ok: false, status: 503, json: async () => ({}) } as Response);
      render(wrap(makeClient(), <ThreadShell session={session("retry-mentions")} title="Retry mentions" onToggleSidebar={() => {}} />));
      const input = await screen.findByLabelText("Message input");
      const catalogCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => /cli-apps|mcp-presets/.test(String(url)));
      await act(async () => { fireEvent.change(input, { target: { value: "@", selectionStart: 1 } }); });
      expect(catalogCalls()).toHaveLength(2);
      fireEvent.change(input, { target: { value: "", selectionStart: 0 } });
      await act(async () => { fireEvent.change(input, { target: { value: "@", selectionStart: 1 } }); });
      expect(catalogCalls()).toHaveLength(4);
      await resetThreadSubtest();
    }

    // Offers sessions across projects in restricted mode.
    const client = makeClient();
    const currentScope = { project_path: "/projects/current", access_mode: "restricted" as const };
    const sameProject = {
      ...session("same-project"), title: "Same project", workspaceScope: currentScope,
      handle: { id: "handle_11111111111111111111111111111111", name: "same-1111111111" },
    };
    const otherProject = {
      ...session("other-project"), title: "Other project",
      workspaceScope: { project_path: "/projects/other", access_mode: "restricted" as const },
      handle: { id: "handle_22222222222222222222222222222222", name: "other-2222222222" },
    };
    render(wrap(client, <ThreadShell
      session={session("current")} sessions={[sameProject, otherProject]}
      title="Current" onToggleSidebar={() => {}} workspaceScope={currentScope}
    />));
    const input = await screen.findByLabelText("Message input");
    fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
    expect(screen.getByRole("option", { name: /Same project/i })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Other project/i })).toBeInTheDocument();
  });

  it("updates @ CLI app suggestions from install broadcasts, ignores stale catalog races, and preserves apps across transient refresh failures", async () => {
    const gimpPayload = (catalogUpdatedAt: string): CliAppsPayload => ({
      apps: [{
        name: "gimp", display_name: "GIMP", category: "image", description: "Image editing",
        requires: "", source: "harness", entry_point: "cli-anything-gimp",
        install_supported: true, installed: true, available: true, status: "installed",
        logo_url: null, brand_color: "#5C5543", skill_installed: true,
      }],
      installed_count: 1,
      catalog_updated_at: catalogUpdatedAt,
    });

    // Updates @ CLI app suggestions when settings broadcasts an install.
    {
      render(wrap(makeClient(), <ThreadShell session={session("chat-cli-apps")} title="Chat chat-cli-apps" onToggleSidebar={() => {}} />));
      const input = await screen.findByLabelText("Message input");
      expect(screen.queryByRole("listbox", { name: "Mentions" })).not.toBeInTheDocument();
      await act(async () => {
        window.dispatchEvent(new CustomEvent(CLI_APPS_CHANGED_EVENT, { detail: gimpPayload("2026-04-18") }));
      });
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      expect(screen.getByRole("listbox", { name: "Mentions" })).toBeInTheDocument();
      expect(screen.getByRole("option", { name: /@gimp/i })).toBeInTheDocument();
      await resetThreadSubtest();
    }

    // Does not let an older catalog request overwrite a newer install event.
    {
      let resolveCatalog!: (response: Response) => void;
      const pendingCatalog = new Promise<Response>((resolve) => { resolveCatalog = resolve; });
      vi.mocked(fetch).mockImplementation((input) => {
        if (String(input).includes("/api/settings/cli-apps?installed_only=1")) return pendingCatalog;
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response);
      });
      render(wrap(makeClient(), <ThreadShell session={session("chat-cli-race")} title="Chat chat-cli-race" onToggleSidebar={() => {}} />));
      const input = await screen.findByLabelText("Message input");
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/settings/cli-apps?installed_only=1", expect.anything()));
      await act(async () => {
        window.dispatchEvent(new CustomEvent(CLI_APPS_CHANGED_EVENT, { detail: gimpPayload("2026-07-30") }));
        resolveCatalog(httpJson({ apps: [], installed_count: 0 }));
        await pendingCatalog;
      });
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      expect(screen.getByRole("option", { name: /@gimp/i })).toBeInTheDocument();
      await resetThreadSubtest();
    }

    // Keeps installed app mentions available during transient catalog refresh failures.
    const obsidianPayload: CliAppsPayload = {
      apps: [{
        name: "obsidian-agent-cli", display_name: "Obsidian", category: "productivity",
        description: "Obsidian automation", requires: "", source: "harness",
        entry_point: "cli-anything-obsidian", install_supported: true, installed: true,
        available: true, status: "installed", logo_url: null, brand_color: "#7C3AED", skill_installed: true,
      }],
      installed_count: 1,
      catalog_updated_at: "2026-07-14",
    };
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).includes("/api/settings/cli-apps?installed_only=1")) throw new Error("temporary catalog failure");
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    render(wrap(makeClient(), <ThreadShell session={session("chat-cli-refresh")} title="Chat chat-cli-refresh" onToggleSidebar={() => {}} />));
    const input = await screen.findByLabelText("Message input");
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CLI_APPS_CHANGED_EVENT, { detail: obsidianPayload }));
    });
    const mention = "@obsidian-agent-cli";
    fireEvent.change(input, { target: { value: mention, selectionStart: mention.length } });
    expect(screen.getByRole("option", { name: /@obsidian-agent-cli/i })).toBeInTheDocument();
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(screen.getByRole("option", { name: /@obsidian-agent-cli/i })).toBeInTheDocument();
    expect(screen.getByTestId("composer-cli-mention-obsidian-agent-cli")).toHaveTextContent("@Obsidian");
    expect(input).toHaveValue("@Obsidian");
  });

  it("submits named /trigger without flashing or persisting a user bubble in new and existing chats while showing the creation toast", async () => {
    const client = makeClient();
    const command = `nanobot --home /tmp/team trigger trg_new "message"`;
    let confirm!: () => void;
    client.sendSystemCommand.mockImplementationOnce(() => new Promise((resolve) => {
      confirm = () => resolve({ command_result: { command: "/trigger", trigger: { id: "trg_new", name: "Release monitor", command } } });
    }));
    let resolveCreate!: (id: string) => void;
    const onCreateChat = vi.fn(() => new Promise<string>((resolve) => { resolveCreate = resolve; }));

    const { rerender } = render(wrap(
      client,
      <ThreadShell
        session={null}
        title="New chat"
        onToggleSidebar={() => {}}
        onCreateChat={onCreateChat}
      />,
    ), { wrapper: ToastProvider });

    // New chat (/new): while session creation is pending, /trigger <name> must not flash as an opening bubble.
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/trigger Release monitor" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(onCreateChat).toHaveBeenCalledOnce());
    expect(within(screen.getByRole("status")).queryByText("/trigger Release monitor")).not.toBeInTheDocument();

    // Complete session creation and navigate ThreadShell to the newly bound chat.
    await act(async () => {
      resolveCreate("chat-trigger-new");
    });
    rerender(wrap(
      client,
      <ThreadShell
        session={session("chat-trigger-new")}
        title="New chat"
        onToggleSidebar={() => {}}
        onCreateChat={onCreateChat}
      />,
    ));

    await waitFor(() => expect(client.sendSystemCommand).toHaveBeenCalledWith("chat-trigger-new", "/trigger Release monitor", expect.any(Object)));
    expect(client.sendMessage).not.toHaveBeenCalled();
    rerender(wrap(client, <ThreadShell session={session("other-chat")} title="Other chat" onToggleSidebar={() => {}} />));
    await act(async () => confirm());

    expect(await screen.findByText("Trigger created: Release monitor")).toBeVisible();
    const copy = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
      fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
      expect(await screen.findByText("Copied")).toBeVisible();
      expect(copy.mock.calls).toEqual([[command], [command]]);
    } finally { copy.mockRestore(); }
    expect(screen.queryByText("/trigger Release monitor")).not.toBeInTheDocument();

    // Existing chat: a second named /trigger also avoids flashing a user bubble, while errors stay visible.
    client.sendSystemCommand.mockResolvedValueOnce({ text: "Trigger name already exists." });
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/TRIGGER@bot\tDeploy check" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(await screen.findByText("Trigger name already exists.")).toBeVisible();
  });
});
