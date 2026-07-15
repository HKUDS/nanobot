import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionInfoPopover } from "@/components/thread/SessionInfoPopover";
import { setAppLanguage } from "@/i18n";
import type { WebUIMutationTransport } from "@/lib/api";

const requestMutation = vi.fn();
const client: WebUIMutationTransport = { requestMutation };

function automationJob(
  nextRunAt = Date.now() + 3_600_000,
  state: Record<string, unknown> = {},
) {
  return {
    id: "job-1",
    name: "Morning check",
    enabled: true,
    schedule: { kind: "every", every_ms: 3_600_000 },
    payload: { message: "Check the project status" },
    state: { next_run_at_ms: nextRunAt, ...state },
  };
}

function automationsResponse(jobs: unknown[]) {
  return {
    ok: true,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => ({
      jobs,
    }),
  } as Response;
}

describe("SessionInfoPopover", () => {
  beforeAll(async () => { await import("@/components/settings/system/AutomationsSettings"); });

  beforeEach(async () => {
    await setAppLanguage("en");
    requestMutation.mockReset();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(automationsResponse([automationJob()])),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("loads automations, opens details, retains cache across refreshes, and coalesces focus fetches", async () => {
    const user = userEvent.setup();

    // 1. Loads and displays session automations when opened, opens detail dialog, and restores focus
    {
      render(
        <SessionInfoPopover
          client={client}
          sessionKey="websocket:chat-1"
          token="tok"
        />,
      );

      const trigger = screen.getByRole("button", { name: "Automations for this chat" });
      fireEvent.pointerMove(trigger, { pointerType: "mouse" });
      expect(await screen.findByRole("tooltip")).toHaveTextContent("Automations for this chat");
      await user.click(trigger);

      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          "/api/sessions/websocket%3Achat-1/automations",
          expect.objectContaining({
            headers: { Authorization: "Bearer tok" },
          }),
        );
      });
      const row = await screen.findByRole("button", { name: /Morning check/ });
      expect(row).toHaveAttribute("aria-haspopup", "dialog");
      expect(screen.queryByText("Check the project status")).not.toBeInTheDocument();

      await user.click(row);
      await screen.findByText("Check the project status");
      const detail = screen.getByRole("dialog", { name: "Morning check" });
      expect(detail).toHaveClass("max-w-[520px]", "rounded-modal");
      expect(within(detail).queryByText("Task instructions")).not.toBeInTheDocument();
      expect(within(detail).getByText("Check the project status")).toBeInTheDocument();
      await user.click(within(detail).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Morning check" })).not.toBeInTheDocument());
      expect(trigger).toHaveFocus();
      cleanup();
    }

    // 2. Skeleton on initial request, keeps jobs on reopen/failed refresh, resets on session change
    {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(automationsResponse([automationJob()])));
      let finish!: (response: Response) => void;
      vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      const view = render(<SessionInfoPopover client={client} sessionKey="websocket:chat-1" token="tok" />);
      await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
      expect(screen.getByRole("status", { name: "Loading automations" })).toHaveAttribute("aria-busy", "true");
      await act(async () => finish(automationsResponse([automationJob()])));
      expect(await screen.findByRole("button", { name: /Morning check/ })).toBeVisible();
      await user.keyboard("{Escape}");
      let fail!: (error: Error) => void;
      vi.mocked(fetch).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
      await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
      expect(screen.getByRole("button", { name: /Morning check/ })).toBeVisible();
      expect(screen.queryByRole("status", { name: "Loading automations" })).not.toBeInTheDocument();
      await act(async () => fail(new Error("Refresh failed")));
      expect(screen.getByRole("button", { name: /Morning check/ })).toBeVisible();
      vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      view.rerender(<SessionInfoPopover client={client} sessionKey="websocket:chat-2" token="tok" />);
      expect(screen.queryByRole("button", { name: /Morning check/ })).not.toBeInTheDocument();
      expect(screen.getByRole("status", { name: "Loading automations" })).toBeVisible();
      await act(async () => finish(automationsResponse([])));
      expect(await screen.findByText("No automations in this session yet.")).toBeVisible();
      cleanup();
    }

    // 3. Coalesces focus refreshes while a session automation request is in flight
    {
      let resolveRequest!: (response: Response) => void;
      const pendingRequest = new Promise<Response>((resolve) => {
        resolveRequest = resolve;
      });
      const fetchMock = vi.fn(() => pendingRequest);
      vi.stubGlobal("fetch", fetchMock);

      render(
        <SessionInfoPopover
          client={client}
          sessionKey="websocket:chat-1"
          token="tok"
        />,
      );

      await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveRequest(automationsResponse([]));
        await pendingRequest;
      });
    }
  });

  it("manages disable/enable, edit save guards, and delete confirmation retries through the detail dialog", async () => {
    const user = userEvent.setup();

    // 1. Disable and re-enable a session task
    {
      const boundJob = { ...automationJob(), origin: {
        session_key: "websocket:chat-1", channel: "websocket", chat_id: "chat-1",
      } };
      vi.mocked(fetch).mockResolvedValue(automationsResponse([boundJob]));
      const pausedJob = { ...boundJob, enabled: false };
      requestMutation.mockResolvedValue({ jobs: [pausedJob] });

      render(
        <SessionInfoPopover
          client={client}
          sessionKey="websocket:chat-1"
          token="tok"
        />,
      );

      await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
      await user.click(await screen.findByRole("button", { name: /Morning check/ }));
      await screen.findByText("Check the project status");
      const detail = screen.getByRole("dialog", { name: "Morning check" });
      await user.click(within(detail).getByRole("button", { name: "More actions" }));
      await user.click(screen.getByRole("menuitem", { name: "Disable" }));

      expect(requestMutation).toHaveBeenCalledWith(
        "automation.disable",
        { id: "job-1" },
        20_000,
      );
      await waitFor(() => expect(within(detail).getByRole("button", { name: "More actions" })).toBeEnabled());
      await user.click(within(detail).getByRole("button", { name: "More actions" }));
      expect(screen.getByRole("menuitem", { name: "Enable" })).toBeVisible();
      requestMutation.mockResolvedValue({ jobs: [boundJob] });
      await user.click(screen.getByRole("menuitem", { name: "Enable" }));
      expect(requestMutation).toHaveBeenLastCalledWith(
        "automation.enable", { id: "job-1" }, 20_000,
      );
      await user.click(within(detail).getByRole("button", { name: "More actions" }));
      expect(screen.getByRole("menuitem", { name: "Disable" })).toBeVisible();
      await user.keyboard("{Escape}");
      expect(within(detail).getByRole("button", { name: "More actions" })).toHaveFocus();
      cleanup();
    }

    // 2. Blocks Escape and outside clicks while saving edit, keeps error and draft
    {
      requestMutation.mockReset();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(automationsResponse([automationJob()])));
      let failSave!: (error: Error) => void;
      requestMutation.mockImplementationOnce(() => new Promise((_, reject) => { failSave = reject; }));
      render(
        <SessionInfoPopover
          client={client}
          sessionKey="websocket:chat-1"
          token="tok"
        />,
      );

      await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
      await user.click(await screen.findByRole("button", { name: /Morning check/ }));
      await user.click(await screen.findByRole("button", { name: "Edit" }));
      const editor = await screen.findByRole("dialog", { name: "Edit task" });
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      const name = within(editor).getByRole("textbox", { name: "Name" });
      await user.clear(name);
      await user.type(name, "Edited task name");
      const save = within(editor).getByRole("button", { name: "Save" });
      await user.click(save);
      expect(save).toBeDisabled();
      await user.keyboard("{Escape}");
      expect(editor).toBeVisible();
      fireEvent.pointerDown(editor.closest("[data-dialog-backdrop]")!);
      expect(editor).toBeVisible();

      await act(async () => failSave(new Error("Could not save schedule")));
      expect(await within(editor).findByRole("alert")).toHaveTextContent("Could not save schedule");
      expect(save).toBeEnabled();
      expect(name).toHaveValue("Edited task name");
      await user.click(within(editor).getByRole("button", { name: "Cancel" }));

      expect(await screen.findByRole("dialog", { name: "Morning check" })).toBeVisible();
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      cleanup();
    }

    // 3. Keeps delete confirmation open until settled so failures can be retried
    {
      requestMutation.mockReset();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(automationsResponse([automationJob()])));
      let failDelete!: (error: Error) => void;
      requestMutation.mockImplementationOnce(() => new Promise((_, reject) => { failDelete = reject; }));
      render(<SessionInfoPopover client={client} sessionKey="websocket:chat-1" token="tok" />);
      await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
      await user.click(await screen.findByRole("button", { name: /Morning check/ }));
      const detail = await screen.findByRole("dialog", { name: "Morning check" });
      await user.click(within(detail).getByRole("button", { name: "More actions" }));
      await user.click(screen.getByRole("menuitem", { name: "Delete" }));
      const confirmation = await screen.findByRole("dialog", { name: "Delete automation" });
      const remove = within(confirmation).getByRole("button", { name: "Delete" });
      await user.click(remove);
      expect(remove).toBeDisabled();
      fireEvent.pointerDown(confirmation.closest("[data-dialog-backdrop]")!);
      expect(confirmation).toBeVisible();
      await user.keyboard("{Escape}");
      expect(confirmation).toBeVisible();

      await act(async () => failDelete(new Error("Could not delete schedule")));
      expect(within(confirmation).getByRole("alert")).toHaveTextContent("Could not delete schedule");
      expect(remove).toBeEnabled();
      requestMutation.mockResolvedValueOnce({ jobs: [] });
      await user.click(remove);
      await waitFor(() => expect(confirmation).not.toBeInTheDocument());
    }
  });

  it("renders Chinese localization, deferred pending labels, and local trigger details", async () => {
    const user = userEvent.setup();

    // 1. Localizes the panel chrome in Simplified Chinese
    {
      await setAppLanguage("zh-CN");
      render(
        <SessionInfoPopover
          client={client}
          sessionKey="websocket:chat-1"
          token="tok"
        />,
      );

      await user.click(screen.getByRole("button", { name: "本会话的自动任务" }));

      expect(await screen.findByText("自动任务")).toBeInTheDocument();
      expect(screen.getByText("Morning check")).toBeInTheDocument();
      expect(screen.getByText(/下次/)).toBeInTheDocument();
      expect(screen.queryByText("Session")).not.toBeInTheDocument();
      expect(screen.queryByText("Automations")).not.toBeInTheDocument();
      cleanup();
      await setAppLanguage("en");
    }

    // 2. Short pending label for deferred automations
    {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          automationsResponse([automationJob(Date.now() - 1000, { pending: true })]),
        ),
      );

      render(
        <SessionInfoPopover
          client={client}
          sessionKey="websocket:chat-1"
          token="tok"
        />,
      );

      await user.click(screen.getByRole("button", { name: "Automations for this chat" }));

      expect(await screen.findByText("Runs shortly")).toBeInTheDocument();
      expect(screen.queryByText(/ago/i)).not.toBeInTheDocument();
      cleanup();
    }

    // 3. Actual message and command received by a local trigger
    {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          automationsResponse([
            {
              id: "trg_123",
              name: "PR monitor",
              enabled: true,
              kind: "local_trigger",
              schedule: { kind: "local" },
              payload: {
                kind: "local_trigger",
                message: "Review PR #4591",
                command: 'nanobot trigger trg_123 "message"',
              },
              state: { pending: false },
            },
          ]),
        ),
      );

      render(
        <SessionInfoPopover
          client={client}
          sessionKey="websocket:chat-1"
          token="tok"
        />,
      );

      await user.click(screen.getByRole("button", { name: "Automations for this chat" }));

      const row = await screen.findByRole("button", { name: /PR monitor/ });
      expect(screen.queryByText("Review PR #4591")).not.toBeInTheDocument();
      await user.click(row);
      await screen.findByText("Latest message");
      const detail = screen.getByRole("dialog", { name: "PR monitor" });
      expect(within(detail).getByText("Latest message")).toBeInTheDocument();
      expect(within(detail).getByText("Review PR #4591")).toBeInTheDocument();
      expect(within(detail).getByText("Command")).toBeInTheDocument();
      expect(within(detail).getByText('nanobot trigger trg_123 "message"')).toBeInTheDocument();
    }
  });

  it("shows the pending local trigger message separately from its command in chat details", async () => {
    const command = 'nanobot trigger trg_review "message"';
    const pendingMessage = "Review the WebUI changes";
    vi.mocked(fetch).mockResolvedValue(automationsResponse([{
      ...automationJob(), id: "trg_review", name: "PR review", kind: "local_trigger",
      schedule: { kind: "local" }, payload: { kind: "local_trigger", message: command, command },
      state: { pending: true, pending_message: pendingMessage },
    }]));
    const user = userEvent.setup();
    render(<SessionInfoPopover client={client} sessionKey="websocket:chat-1" token="tok" />);
    await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
    await user.click(await screen.findByRole("button", { name: /PR review/ }));

    const detail = await screen.findByRole("dialog", { name: "PR review" });
    expect(within(detail).getByText(pendingMessage)).toBeVisible();
    expect(within(detail).getByText(command)).toBeVisible();
  });

  it("refreshes while open so completed one-shot automations disappear", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn()
        .mockResolvedValueOnce(automationsResponse([automationJob(Date.now() + 1000)]))
        .mockResolvedValue(automationsResponse([])),
    );
    const user = userEvent.setup();

    render(
      <SessionInfoPopover
        client={client}
        sessionKey="websocket:chat-1"
        token="tok"
      />,
    );

    await user.click(screen.getByRole("button", { name: "Automations for this chat" }));
    expect(await screen.findByText("Morning check")).toBeInTheDocument();

    await waitFor(
      () => {
        expect(screen.queryByText("Morning check")).not.toBeInTheDocument();
      },
      { timeout: 4500 },
    );
    expect(screen.getByText("No automations in this session yet.")).toBeInTheDocument();
  }, 8000);
});
