import {
  scenario, connectSpy, deleteChatSpy, clickDeleteAction, queryDrawerButton, getDrawerButton,
  findDrawerButton, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TOAST_ACTION_MS } from "@/components/ui/toast";
import type { SessionAutomationJob } from "@/lib/types";
import App from "@/App";
import { openOverview } from "./open-overview";

describe("App layout", () => {
  it("handles pending topic deletion, active-chat switch, linked automation confirmation, and bulk delete", async () => {
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "First chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Second chat",
        },
      ];
      window.history.replaceState(null, "", "/#/chat/websocket%3Achat-a");

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      expect(await findDrawerButton(drawer, "First chat")).toBeInTheDocument();
      fireEvent.pointerDown(within(drawer).getByLabelText("Topic actions for First chat"), {
        button: 0,
      });
      const deleteFirst = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteFirst);
        expect(screen.getByText("Topic will be deleted")).toBeVisible();
        expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
        expect(queryDrawerButton(drawer, "First chat")).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS - 1); });
        expect(deleteChatSpy).not.toHaveBeenCalled();
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      } finally {
        vi.useRealTimers();
      }
      expect(deleteChatSpy).toHaveBeenCalledTimes(1);
      expect(deleteChatSpy).toHaveBeenCalledWith("websocket:chat-a");
      const reopen = await openOverview();
      expect(getDrawerButton(reopen, "Second chat")).toBeInTheDocument();
      expect(document.body.style.pointerEvents).not.toBe("none");

      fireEvent.pointerDown(within(reopen).getByLabelText("Topic actions for Second chat"), { button: 0 });
      const deleteLast = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteLast);
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(deleteChatSpy).toHaveBeenCalledWith("websocket:chat-b");
      } finally {
        vi.useRealTimers();
      }
    }

    for (const outcome of ["undo", "failure", "unmount"] as const) {
      await resetAppScenario();
      scenario.mockSessions = ["Review notes", "Release notes"].map((title, index) => ({
        key: `websocket:chat-${index}`,
        channel: "websocket",
        chatId: `chat-${index}`,
        createdAt: "2026-04-16T10:00:00Z",
        updatedAt: "2026-04-16T10:00:00Z",
        title,
        preview: "",
      }));
      if (outcome === "failure") deleteChatSpy.mockRejectedValueOnce(new Error("Offline"));
      const { unmount } = render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.pointerDown(await within(drawer).findByLabelText("Topic actions for Review notes"), { button: 0 });
      const deleteItem = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteItem);
        expect(queryDrawerButton(drawer, "Review notes")).not.toBeInTheDocument();
        expect(screen.getByText("Topic will be deleted").closest('[role="status"]')).toHaveTextContent("Review notes");
        expect(deleteChatSpy).not.toHaveBeenCalled();

        if (outcome === "undo") fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        if (outcome === "unmount") unmount();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });

        if (outcome === "failure") {
          expect(deleteChatSpy).toHaveBeenCalledWith("websocket:chat-0");
          expect(screen.getByRole("alert")).toHaveTextContent("Could not delete the topic");
        } else {
          expect(deleteChatSpy).not.toHaveBeenCalled();
        }
        if (outcome !== "unmount") {
          expect(getDrawerButton(drawer, "Review notes")).toBeVisible();
        }
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      scenario.mockSessions = ["a", "b"].map((id) => ({
        key: `websocket:chat-${id}`, channel: "websocket", chatId: `chat-${id}`, title: `Topic ${id}`, preview: "",
        createdAt: "2026-04-16T10:00:00Z", updatedAt: "2026-04-16T10:00:00Z",
      }));
      const job: SessionAutomationJob = {
        id: "late-job", name: "Added during undo", enabled: true,
        schedule: { kind: "every", every_ms: 86_400_000 }, payload: { message: "Check the repo" }, state: {},
      };
      deleteChatSpy.mockResolvedValueOnce({ deleted: false, blocked_by_automations: true, automations: [job] })
        .mockResolvedValueOnce({ deleted: false, blocked_by_automations: true,
          automations: [job, { ...job, id: "another-job", name: "Added after confirmation" }],
        });
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.pointerDown(await within(drawer).findByLabelText("Topic actions for Topic b"), { button: 0 });
      const deleteItem = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteItem);
        expect(screen.getByText("Topic will be deleted")).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(deleteChatSpy.mock.calls).toEqual([["websocket:chat-b"]]);
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

        const confirmToast = screen.getByText("Delete topic and linked automations?").closest<HTMLElement>("[data-toast-tone]")!;
        expect(confirmToast).toHaveAttribute("data-toast-timed", "false");
        expect(within(confirmToast).getByRole("status")).not.toHaveAttribute("title");
        fireEvent.pointerDown(within(drawer).getByLabelText("Topic actions for Topic b"), { button: 0 });
        await clickDeleteAction(screen.getByRole("menuitem", { name: "Delete" }));
        expect(getDrawerButton(drawer, "Topic b")).toBeVisible();
        expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
        await clickDeleteAction(within(confirmToast).getByRole("button", { name: "1 automation" }));
        const popover = screen.getByRole("dialog");
        expect(within(popover).getByText("Topic b")).toBeVisible();
        expect(within(popover).getByText("Added during undo")).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS * 3); });
        expect(deleteChatSpy).toHaveBeenCalledTimes(1);

        await clickDeleteAction(within(confirmToast).getByRole("button", { name: "Delete" }));
        expect(confirmToast).toHaveAttribute("data-toast-timed", "true");
        expect(within(confirmToast).getByText("Topic will be deleted")).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        const updated = screen.getByText("Delete topic and linked automations?").closest<HTMLElement>("[data-toast-tone]")!;
        expect(within(updated).getByRole("button", { name: "2 automations" })).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS * 2); });
        expect(getDrawerButton(drawer, "Topic b")).toBeVisible();
        expect(deleteChatSpy).toHaveBeenCalledTimes(2);
        expect(deleteChatSpy).toHaveBeenLastCalledWith("websocket:chat-b", { confirmedAutomationIds: ["late-job"] });
        await clickDeleteAction(within(updated).getByRole("button", { name: "Delete" }));
        expect(queryDrawerButton(drawer, "Topic b")).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(deleteChatSpy).toHaveBeenCalledTimes(3);
        expect(deleteChatSpy).toHaveBeenLastCalledWith("websocket:chat-b", { confirmedAutomationIds: ["late-job", "another-job"] });
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      scenario.mockSessions = ["a", "b"].map(id => ({
        key: `websocket:chat-${id}`, channel: "websocket", chatId: `chat-${id}`, title: `Topic ${id}`,
        preview: "", createdAt: null, updatedAt: null,
      }));
      let fail!: (error: Error) => void;
      let succeed!: () => void;
      deleteChatSpy.mockImplementation(key => key.endsWith("a")
        ? new Promise((_, reject) => { fail = reject; }) : new Promise<void>(resolve => { succeed = resolve; }));
      render(<App />);
      await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      fireEvent.click(await within(drawer).findByRole("button", { name: "Select: Topic a" }));
      const bar = within(screen.getByTestId("mission-control-batch-bar"));
      fireEvent.click(bar.getByRole("button", { name: "Select all" }));
      vi.useFakeTimers();
      try {
        fireEvent.click(bar.getByRole("button", { name: "Delete" }));
        expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
        expect(deleteChatSpy).not.toHaveBeenCalled();
        for (const title of ["Topic a", "Topic b"]) expect(queryDrawerButton(drawer, title)).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        await act(async () => { fail(new Error("Offline")); });
        expect(getDrawerButton(drawer, "Topic a")).toBeVisible();
        expect(queryDrawerButton(drawer, "Topic b")).not.toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent("Could not delete the topic");
        await act(async () => { succeed(); });
        expect(queryDrawerButton(drawer, "Topic b")).not.toBeInTheDocument();
        expect(deleteChatSpy).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [
        {
          key: "websocket:chat-a",
          channel: "websocket",
          chatId: "chat-a",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          preview: "First chat",
        },
        {
          key: "websocket:chat-b",
          channel: "websocket",
          chatId: "chat-b",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          preview: "Second chat",
        },
      ];
      const blocked = { deleted: false, blocked_by_automations: true, automations: [{
        id: "job-1", name: "Daily repo check", enabled: true,
        schedule: { kind: "every", every_ms: 86_400_000 }, payload: { message: "Check the repo" },
        state: { next_run_at_ms: Date.UTC(2026, 3, 17, 10, 0, 0) },
      }] };
      deleteChatSpy.mockResolvedValueOnce(blocked).mockResolvedValueOnce(blocked);
      await i18n.changeLanguage("zh-CN");

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const drawer = await openOverview();
      await findDrawerButton(drawer, "First chat");

      fireEvent.pointerDown(within(drawer).getByLabelText(/First chat.*话题操作/), {
        button: 0,
      });
      const deleteItem = await screen.findByRole("menuitem", { name: "删除" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteItem);
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
        expect(getDrawerButton(drawer, "First chat")).toBeVisible();
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
        const toast = screen.getByText("删除话题及关联自动任务？").closest<HTMLElement>("[data-toast-tone]")!;
        expect(toast).toHaveAttribute("data-toast-timed", "false");
        expect(within(toast).getByRole("status")).not.toHaveAttribute("title");
        expect(toast.textContent).not.toContain("·");

        await clickDeleteAction(within(toast).getByRole("button", { name: "1 个任务" }));
        const details = screen.getByRole("dialog");
        expect(within(details).getByText("First chat")).toBeVisible();
        expect(within(details).getByText("Daily repo check")).toBeVisible();
        expect(details.textContent).not.toContain("·");

        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS * 3); });
        expect(deleteChatSpy.mock.calls).toEqual([["websocket:chat-a"]]);

        await clickDeleteAction(within(details).getByRole("button", { name: "从本次删除中移除「First chat」" }));
        expect(screen.queryByText("删除话题及关联自动任务？")).not.toBeInTheDocument();
        expect(deleteChatSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }

      const reopen = await openOverview();
      fireEvent.pointerDown(within(reopen).getByLabelText(/First chat.*话题操作/), { button: 0 });
      const deleteAgain = await screen.findByRole("menuitem", { name: "删除" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deleteAgain);
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });

        const confirmToast = screen.getByText("删除话题及关联自动任务？").closest<HTMLElement>("[data-toast-tone]")!;
        expect(document.querySelectorAll("[data-toast-tone]")).toHaveLength(1);
        await clickDeleteAction(within(confirmToast).getByRole("button", { name: "删除" }));

        expect(document.querySelectorAll("[data-toast-tone]")).toHaveLength(1);
        expect(confirmToast).toHaveAttribute("data-toast-timed", "true");
        expect(within(confirmToast).getByText("即将删除话题")).toBeVisible();
        expect(within(confirmToast).getByRole("button", { name: "撤销" })).toBeVisible();
        expect(deleteChatSpy).toHaveBeenCalledTimes(2);

        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS - 1); });
        expect(deleteChatSpy).toHaveBeenCalledTimes(2);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(deleteChatSpy).toHaveBeenCalledTimes(3);
        expect(deleteChatSpy).toHaveBeenLastCalledWith("websocket:chat-a", { confirmedAutomationIds: ["job-1"] });
      } finally {
        vi.useRealTimers();
      }
    }
  }, 30_000);
});
