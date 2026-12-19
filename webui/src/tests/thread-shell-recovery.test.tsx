import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { focusWithTab } from "./focus-with-tab";

import { ThreadShell } from "@/components/thread/ThreadShell";
import { ToastProvider } from "@/components/ui/toast";
import i18n from "@/i18n";
import {
  makeClient,
  wrap,
  expectSendMessageWithTurn,
  session,
  resetThreadSubtest,
  setupThreadShell,
} from "./thread-shell-fixtures";
import { modelSettings } from "./thread-shell-settings";

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("uses gateway sandbox launcher notices and links to path editor for bwrap and seatbelt", async () => {
    for (const [backend, browserPlatform, launcher, action] of [
      ["bwrap", "MacIntel", "Bubblewrap (bwrap)", "Configure bwrap path"],
      ["seatbelt", "Linux x86_64", "macOS Seatbelt (sandbox-exec)", "Configure sandbox-exec path"],
    ] as const) {
      const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue(browserPlatform);
      try {
        const client = makeClient();
        const openSettings = vi.fn();
        const settings = modelSettings("test-model", "deepseek");
        settings.advanced.exec_sandbox_status = {
          state: "unavailable", reason: "launcher_missing", launcher: null,
          revision: "gateway-launcher", supported_backend: backend,
        };
        render(wrap(client, <ThreadShell session={session("sandbox-notice")} title="Sandbox notice"
          onToggleSidebar={() => {}} settingsSnapshot={settings} onOpenSandboxSettings={openSettings}
        />, undefined, "tok", ["webui.sandbox-settings.v1"]));
        const input = await screen.findByRole("textbox");
        fireEvent.change(input, { target: { value: "Keep my draft" } });
        input.focus();
        act(() => {
          client._emitChat("sandbox-notice", { event: "user_message", chat_id: "sandbox-notice",
            turn_id: "sandbox-turn", starts_turn: true, text: "Run a command" });
          client._emitChat("sandbox-notice", { event: "message", chat_id: "sandbox-notice", text: "",
            turn_id: "sandbox-turn", kind: "progress", tool_events: [{
              name: "exec", phase: "error", error_code: "sandbox_launcher_missing", call_id: "sandbox-command",
            }] });
        });
        const banner = (await screen.findByRole("button", { name: action })).closest<HTMLElement>(".toast-card")!;
        expect(banner, backend).toHaveTextContent(launcher);
        expect(input, backend).toHaveFocus();
        fireEvent.click(within(banner).getByRole("button", { name: action }));
        expect(openSettings, backend).toHaveBeenCalledWith("sandbox-launcher");
        expect(input, backend).toHaveValue("Keep my draft");
      } finally {
        platform.mockRestore();
      }
      await resetThreadSubtest();
    }
  });

  it("surfaces uncorrelated size errors, preset action toasts for image failures, and localized delivery failures", async () => {
    // Uncorrelated message_too_big dismissible banner.
    {
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await act(async () => {});
      await act(async () => { client._emitError({ kind: "message_too_big" }); });
      const banner = await screen.findByRole("alert");
      expect(banner).toHaveTextContent("Message too large");
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      await waitFor(() => { expect(screen.queryByRole("alert")).not.toBeInTheDocument(); });
      await resetThreadSubtest();
    }

    // Image failure preset action toasts when there is no work to recover.
    for (const [errorKind, toastTitle] of [
      ["unsupported_image", "Image input is off for this preset"],
      ["image_request_rejected", "The model rejected the image request"],
    ] as const) {
      const chatId = "chat-image-failure";
      const client = makeClient();
      const inspectPreset = vi.fn();
      render(wrap(client, <ToastProvider>
        <ThreadShell
          session={{ ...session(chatId), modelPreset: "test-vision" }}
          title="Chat image failure" composerActive={false}
          onToggleSidebar={() => {}} onInspectImagePreset={inspectPreset}
        />
      </ToastProvider>));
      await act(async () => {});
      act(() => client._emitChat(chatId, {
        event: "turn_end", chat_id: chatId, turn_id: "image-turn",
        outcome: "failed", failure_kind: "model", failure_error_kind: errorKind,
      }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      act(() => client._emitChat(chatId, {
        event: "recovery_state", chat_id: chatId, recovery_id: "image-attempt",
        status: "recovered", reason: "input_rejected", failure_error_kind: errorKind,
      }));
      const toast = await screen.findByRole("alert");
      expect(document.querySelector(".thread-viewport [data-toast-anchor=thread]")).not.toBeNull();
      expect(toast.closest('body > [data-toast-viewport="thread"] [data-toast-tone="error"]')).not.toBeNull();
      expect(toast).toHaveTextContent(toastTitle);
      expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "View preset" }));
      expect(inspectPreset).toHaveBeenCalledOnce();
      expect(inspectPreset).toHaveBeenCalledWith("test-vision");
      await resetThreadSubtest();
    }

    // Localized delivery failures without ending the active turn, then turn failure.
    await i18n.changeLanguage("zh-CN");
    const client = makeClient();
    const chatId = "delivery-failure";
    const onTurnEnd = vi.fn();
    render(wrap(client, <ThreadShell session={session(chatId)} title="Failures" onToggleSidebar={() => {}} onTurnEnd={onTurnEnd} />));
    await act(async () => {});
    act(() => client._emitChat(chatId, { event: "goal_status", chat_id: chatId, turn_id: "current", status: "running", started_at: 1234 }));
    const before = client.getRunState(chatId);
    expect(before.active).toBe(true);
    act(() => client._emitChat(chatId, { event: "turn_failure_notice", chat_id: chatId, failure_kind: "internal" }));
    expect(screen.getByText("请求因内部错误未能完成")).toBeVisible();
    expect(client.getRunState(chatId)).toEqual(before);
    expect(onTurnEnd).not.toHaveBeenCalled();
    act(() => client._emitChat(chatId, { event: "turn_end", chat_id: chatId, turn_id: "current", outcome: "failed", failure_kind: "tool" }));
    expect(screen.getByText("工具执行失败")).toBeVisible();
    expect(client.getRunState(chatId).active).toBe(false);
    expect(onTurnEnd).toHaveBeenCalledOnce();
  });

  it("shows one scoped model notice for live failure and attached recovery", async () => {
    for (const [errorKind, message] of [
      ["context_window_exceeded", "This request exceeds the model's context window. Shorten your input or start a new session with /new."],
      ["empty_final_response", "No final reply from the model"],
      ["empty_final_response_length", "Output limit reached before the final reply"],
    ] as const) {
      const client = { ...makeClient(), requestMutation: vi.fn().mockResolvedValue({}) };
      const chatId = "empty-final";
      const scene = (id: string) => wrap(client,
        <ThreadShell session={session(id)} title={id} composerActive={false} onToggleSidebar={() => {}} />);
      const { rerender } = render(scene(chatId));
      await act(async () => {});
      act(() => client._emitChat(chatId, {
        event: "turn_end", chat_id: chatId, turn_id: "turn", turn_seq: 2,
        outcome: "failed", failure_kind: "model", failure_error_kind: errorKind,
      }));
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
      const recovery = { recovery_id: "recovery", status: "awaiting_user" as const, reason: "model_request_failed", failure_error_kind: errorKind };
      act(() => client._emitChat(chatId, { event: "recovery_state", chat_id: chatId, ...recovery }));
      expect(document.querySelector(".thread-viewport [data-toast-anchor=thread]")).not.toBeNull();
      expect(screen.getByText(message).closest("body > [data-toast-viewport=thread]")).not.toBeNull();
      expect(screen.getByText(message).closest(".toast-card")).toHaveAttribute("data-toast-timed", "false");
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
      await act(async () => rerender(scene("another-chat")));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await act(async () => rerender(scene(chatId)));
      act(() => client._emitChat(chatId, { event: "attached", chat_id: chatId, recovery_state: recovery }));
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      const action = errorKind === "empty_final_response" ? "dismiss" : "continue";
      fireEvent.click(screen.getByRole("button", { name: action === "dismiss" ? "Dismiss" : "Continue" }));
      expect(client.requestMutation).toHaveBeenCalledWith(`recovery.${action}`, { chat_id: chatId, recovery_id: "recovery" });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }
  });

  it("keeps one terminal model failure visible until the next user action with or without recovery", async () => {
    for (const recoverable of [false, true]) {
      const client = makeClient();
      await act(async () => { await i18n.changeLanguage("zh-CN"); });
      render(wrap(client, <ThreadShell session={session("chat-model-failure")} title="Chat model failure" onToggleSidebar={() => {}} />));
      await act(async () => {});
      act(() => {
        client._emitChat("chat-model-failure", {
          event: "turn_end", chat_id: "chat-model-failure", turn_id: "turn-model-failure",
          outcome: "failed", failure_kind: "model", failure_error_kind: "connection",
          failure_attempts: 4, failure_message: "Unlocalized server failure",
        });
      });
      const banner = await screen.findByRole("alert");
      expect(banner).toHaveTextContent("模型连接异常");
      expect(banner).toHaveTextContent("已尝试 4 次，仍未成功。可稍后继续或切换模型。");
      expect(banner).not.toHaveTextContent("Unlocalized server failure");
      if (recoverable) {
        act(() => {
          client._emitChat("chat-model-failure", {
            event: "recovery_state", chat_id: "chat-model-failure", recovery_id: "model-recovery",
            status: "awaiting_user", reason: "model_request_failed", failure_error_kind: "connection",
          });
        });
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(screen.getByRole("alert")).toHaveTextContent("模型连接异常");
        expect(screen.getByRole("button", { name: "继续" })).toBeEnabled();
      }
      fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: "try again" } });
      fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
      if (recoverable) {
        act(() => {
          client._emitChat("chat-model-failure", {
            event: "recovery_state", chat_id: "chat-model-failure", recovery_id: "model-recovery",
            status: "recovered", reason: "superseded",
          });
        });
      }
      await waitFor(() => { expect(screen.queryByRole("alert")).not.toBeInTheDocument(); });
      expect(screen.getByRole("button", { name: "停止响应" })).toBeInTheDocument();
      const nextTurnId = client.getRunTurnId("chat-model-failure")!;
      act(() => {
        client._emitChat("chat-model-failure", {
          event: "goal_status", chat_id: "chat-model-failure", turn_id: nextTurnId,
          status: "running", started_at: 1_700_000_000,
        });
        client._emitChat("chat-model-failure", {
          event: "delta", chat_id: "chat-model-failure", turn_id: nextTurnId, text: "New request is running",
        });
      });
      expect(await screen.findByText("New request is running")).toBeVisible();
      expect(client.getRunState("chat-model-failure")).toMatchObject({ active: true, startedAt: 1_700_000_000 });
      act(() => client._emitChat("chat-model-failure", { event: "turn_end", chat_id: "chat-model-failure", turn_id: nextTurnId }));
      expect(screen.queryByRole("button", { name: "停止响应" })).not.toBeInTheDocument();
      await resetThreadSubtest();
    }
  });

  it("handles temporary-chat rejected commands, inline rejected message tooltips, and clears stream error banners on chat switch", async () => {
    // Temporary chat rejects unsupported typed command.
    {
      const client = makeClient();
      const chatId = "temp-help";
      render(wrap(client, <ThreadShell session={session(chatId)} temporary title="Temporary chat" onToggleSidebar={() => {}} />));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "/help" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expectSendMessageWithTurn(client, chatId, "/help");
      act(() => client._emitChat(chatId, {
        event: "error", chat_id: chatId, turn_id: client.sendMessage.mock.calls[0][3]?.turnId,
        detail: "temporary_chat_command_rejected",
      }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Temporary chats support only /model and /stop. Use a regular chat for other commands.");
      await resetThreadSubtest();
    }

    // Keeps rejected text editable and explains the failure via inline message tooltip.
    {
      const client = makeClient();
      client.sendMessage.mockImplementationOnce((chatId, _content, _media, options) => {
        client._emitError({ kind: "message_too_big", chatId, turnId: options?.turnId });
        return false;
      });
      render(wrap(client, <ThreadShell session={session("chat-inline-error")} title="Chat inline error" onToggleSidebar={() => {}} />));
      fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "oversized payload" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(client.sendMessage).toHaveBeenCalledTimes(1));
      expect(screen.getByLabelText("Message input")).toHaveValue("oversized payload");
      expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
      const status = screen.getByRole("button", { name: "Not sent: Message too large" });
      expect(screen.getByRole("alert")).toHaveClass("sr-only");
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      focusWithTab(status);
      expect(await screen.findByRole("tooltip")).toHaveTextContent(
        "The server rejected your last message because it exceeded the size limit.",
      );
      await resetThreadSubtest();
    }

    // Clears the stream error banner when switching to another chat.
    const client = makeClient();
    const { rerender } = render(wrap(client, <ThreadShell session={session("chat-a")} title="Chat chat-a" onToggleSidebar={() => {}} />));
    await act(async () => {});
    await act(async () => { client._emitError({ kind: "message_too_big" }); });
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await act(async () => {
      rerender(wrap(client, <ThreadShell session={session("chat-b")} title="Chat chat-b" onToggleSidebar={() => {}} />));
    });
    await waitFor(() => { expect(screen.queryByRole("alert")).not.toBeInTheDocument(); });
  });

  it("locks saved topics by projectLocked, keeps running controls on resumed tasks, and allows new turns after terminal recovery states", async () => {
    for (const projectLocked of [true, undefined]) {
      const client = makeClient();
      const scope = { project_path: "/srv/alpha", project_name: "alpha", access_mode: "restricted" as const };
      const props = {
        title: "Project chat", onToggleSidebar: () => {}, workspaceScope: scope,
        workspaceDefaultScope: scope, workspaceControls: { can_change_project: true },
        onWorkspaceScopeChange: vi.fn(),
      };
      const { rerender } = render(wrap(client, <ThreadShell {...props} session={{ ...session("project-chat"), projectLocked: false }} />));
      expect(await screen.findByRole("button", { name: "Switch directory" })).toBeEnabled();
      expect(screen.getByTestId("thread-header")).not.toHaveTextContent("alpha");
      rerender(wrap(client, <ThreadShell {...props} session={{ ...session("project-chat"), projectLocked }} />));
      expect(screen.queryByRole("button", { name: "Switch directory" })).not.toBeInTheDocument();
      expect(screen.getByTestId("thread-header")).not.toHaveTextContent("alpha");
      expect(screen.getByRole("button", { name: "Workspace access mode: Workspace only" })).toBeEnabled();
      await resetThreadSubtest();
    }

    // Keeps normal running controls when attaching to a resumed task.
    {
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("resuming-chat")} title="Resuming chat" onToggleSidebar={() => {}} />));
      await screen.findByLabelText("Message input");
      act(() => {
        client._emitChat("resuming-chat", {
          event: "attached", chat_id: "resuming-chat",
          recovery_state: { recovery_id: "recovery-1", status: "resuming" },
        });
      });
      expect(screen.queryByText("Restoring interrupted task…")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
      expect(client.sendMessage).toHaveBeenCalledWith("resuming-chat", "/stop");
      await resetThreadSubtest();
    }

    // Allows a new turn after terminal recovery states.
    for (const status of ["awaiting_user", "failed", "recovered"] as const) {
      const client = makeClient();
      render(wrap(client, <ThreadShell session={session("recovered-chat")} title="Recovered chat" onToggleSidebar={() => {}} />));
      const input = await screen.findByLabelText("Message input");
      act(() => {
        client._emitChat("recovered-chat", {
          event: "recovery_state", chat_id: "recovered-chat", recovery_id: "recovery-1", status,
        });
      });
      fireEvent.change(input, { target: { value: "start the next task" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(client.sendMessage).toHaveBeenCalledOnce();
      expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();
      await resetThreadSubtest();
    }
  });

  it("restores active SandboxNotice once recovery_state settles past awaiting_user", async () => {
    const client = makeClient();
    const openSettings = vi.fn();
    const settings = modelSettings("test-model", "deepseek");
    settings.advanced.exec_sandbox_status = {
      state: "unavailable",
      reason: "launcher_missing",
      launcher: null,
      revision: "gateway-launcher",
      supported_backend: "bwrap",
    };
    render(wrap(
      client,
      <ThreadShell
        session={session("sandbox-recovery")}
        title="Sandbox recovery"
        onToggleSidebar={() => {}}
        settingsSnapshot={settings}
        onOpenSandboxSettings={openSettings}
      />,
      undefined,
      "tok",
      ["webui.sandbox-settings.v1"],
    ));
    await screen.findByLabelText("Message input");
    act(() => {
      client._emitChat("sandbox-recovery", {
        event: "user_message", chat_id: "sandbox-recovery", turn_id: "t1", starts_turn: true, text: "Run command",
      });
      client._emitChat("sandbox-recovery", {
        event: "message", chat_id: "sandbox-recovery", text: "", turn_id: "t1", kind: "progress",
        tool_events: [{ name: "exec", phase: "error", error_code: "sandbox_launcher_missing", call_id: "c1" }],
      });
    });
    expect(await screen.findByRole("button", { name: "Configure bwrap path" })).toBeInTheDocument();

    act(() => {
      client._emitChat("sandbox-recovery", {
        event: "recovery_state", chat_id: "sandbox-recovery", recovery_id: "rec-1", status: "awaiting_user",
      });
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Configure bwrap path" })).not.toBeInTheDocument());

    act(() => {
      client._emitChat("sandbox-recovery", {
        event: "recovery_state", chat_id: "sandbox-recovery", recovery_id: "rec-1", status: "recovered",
      });
    });
    expect(await screen.findByRole("button", { name: "Configure bwrap path" })).toBeInTheDocument();
  });
});
